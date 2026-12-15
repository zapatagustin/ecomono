# Sourced by review-receipt-gate.sh and check-diff-size.sh, never run. One place that answers
# "which repository does this delivery command run in?", so both gates resolve it the same way.
#
# delivery_cwd <command> [<git -C value> ...]
#   Moves THIS shell into the directory the delivery runs in and returns 0, or returns 1 with the
#   reason in DCWD_ERR when the target cannot be resolved. A command with no directory change is
#   left where it is (return 0, no cd). What a failure means is each caller's decision: the
#   receipt gate refuses when the session repo is armed, and the diff-size reminder falls back to
#   the session repo and judges the size there.
#
# What is resolved, mirroring omp's own hoist (tools/shell-tokenize.ts extractLeadingCdTarget):
# a LEADING `cd <path>` or `pushd <path>` — one path token, bare or quoted — followed by `&&` or
# `;`; `~` and `~/x` against $HOME; a relative path against the session cwd; then each `git -C`
# value in order. Anything else that changes directory before the delivery cannot be known from
# text, and fails to resolve (return 1) rather than being judged in the session repo, which is
# the wrong repository: a `cd` that is not the first thing (`a && cd x && ...`, a subshell, after `||`), a path with
# `$`, a backtick, a glob character, a backslash or `~user`, a missing directory, and a
# directory that is not inside a git work tree.
#
# ecomono: THE NON-LEADING `cd` SCAN IS TEXT, NOT A SHELL PARSER, and has an open ceiling. Not
# caught, so judged in the directory the gate resolved: `eval`, `source` / `.`, a script piped to
# a shell (`cat <<X | bash`, `echo '...' | sh`), a here-string (`bash <<< '...'`), `"cd"` / `'cd'` /
# `c\d` / `\cd`, `/bin/bash -c` and `bash -o ... -c`, `x=1 cd` / `VAR=1 cd` / `nohup cd`, `env -C`,
# `case ... in x) cd ...;; esac` (`)` is not a command-position separator), `--git-dir` /
# `--work-tree` / `GIT_DIR=`, a backtick command substitution inside double quotes (backticks there
# are usually Markdown), a nested quote inside a `$(...)` in double quotes, `$((1<<2))` (it opens a
# phantom heredoc that hides the lines after it), and a second delivery in a chain.
# Caught: a `cd` after a separator, keyword or prefix (`then`, `do`, `time`, `!`, `command`,
# `builtin`), in a `bash|sh|zsh -c` script, and in a `$(...)` span inside double quotes. Quoted
# text, `#` comments and heredoc bodies are data, except a heredoc that is the stdin of a shell
# (`bash <<X`, `sh -s <<X`) or sits inside `bash|sh|zsh -c "$(...)"`, whose body is scanned. A
# `cd` after the delivery fails to resolve as well (the scan does not know where the delivery
# sits), costing a retry without it.
# Upgrade path: enforce in CI, where the party being gated does not control the command.
# Sets DCWD_S to <text> minus heredoc bodies and quoted strings (each becomes `Q`), so a commit
# message or PR body that mentions `cd` is not read as one. The quoted script of a `bash|sh|zsh -c`
# is the exception: it is kept, between `;`, because that is a command line.
_dcwd_scannable() {
  local t line out="" here="" ind="" i ch q body n l d sp rb j m c depth nl=$'\n'
  local shre='(^|[^[:alnum:]_./-])(bash|sh|zsh|dash|ksh)([[:space:]]+-[[:alnum:]-]+)*[[:space:]]*$'
  local cre='(^|[^[:alnum:]_./-])(bash|sh|zsh|dash|ksh)([[:space:]]+-[[:alnum:]-]+)*[[:space:]]+-[[:alnum:]]*c[[:space:]]+"?\$\('
  local hre="(^|[^<])<<(-?)[[:space:]]*(['\"]?)([[:alnum:]_]+)\\3"
  local sre='(^|[^[:alnum:]_./-])(bash|sh|zsh|dash|ksh)([[:space:]]+-[[:alnum:]-]+)*[[:space:]]+-[[:alnum:]]*c[[:space:]]+$'
  while IFS= read -r line || [ -n "$line" ]; do
    if [ -n "$here" ]; then
      l=$line
      [ -n "$ind" ] && l=${l#"${l%%[!	]*}"}   # <<- strips leading tabs (a literal tab in the class)
      [ "$l" = "$here" ] && here=""
      continue
    fi
    out+=$line$'\n'
    # A heredoc body is data, wherever it sits, unless it feeds a shell: `bash <<X`, `sh -s <<X`,
    # or a `$(...)` that is the argument of `bash -c`. Then it is a script and stays in the scan.
    if [[ $line =~ $hre ]]; then
      d=${BASH_REMATCH[2]} q=${BASH_REMATCH[4]} l=${line%%<<*}
      [[ $l =~ $shre ]] || [[ $l =~ $cre ]] || { ind=$d here=$q; }
    fi
  done <<< "$1"
  t=$out out="" n=${#t}
  for ((i = 0; i < n; i++)); do
    ch=${t:i:1}
    case $ch in
      \\) out+=${t:i:2}; i=$((i + 1)) ;;
      '#')  # a comment runs to the end of the line, when the # starts a word
        case ${out: -1} in
          ""|" "|"	"|";"|"&"|"|"|"("|"$nl") while [ "$i" -lt "$n" ] && [ "${t:i:1}" != "$nl" ]; do i=$((i + 1)); done; i=$((i - 1)) ;;
          *) out+=$ch ;;
        esac ;;
      '$')  # $'..' is ANSI-C quoted: a backslash escapes the next char, so \' does not end it
        if [ "${t:i+1:1}" = "'" ]; then
          i=$((i + 2))
          while [ "$i" -lt "$n" ] && [ "${t:i:1}" != "'" ]; do
            [ "${t:i:1}" = '\' ] && i=$((i + 1))
            i=$((i + 1))
          done
          out+=Q
        else out+=$ch; fi ;;
      \'|\")
        q=$ch body=""; i=$((i + 1))
        while [ "$i" -lt "$n" ] && [ "${t:i:1}" != "$q" ]; do
          if [ "$q" = '"' ] && [ "${t:i:1}" = '\' ]; then body+=${t:i:2}; i=$((i + 2)); continue; fi
          body+=${t:i:1}; i=$((i + 1))
        done
        # A `bash -c` script is a command line. In any other double-quoted body only the `$(...)`
        # spans are (backticks are Markdown there, not a ceiling worth refusing prose for).
        if [[ $out =~ $sre ]]; then out+=";$body;"
        else
          out+=Q
          if [ "$q" = '"' ]; then
            rb=$body
            while [[ $rb == *'$('* ]]; do
              rb=${rb#*'$('} depth=1 j=0 m=${#rb}
              while [ "$j" -lt "$m" ] && [ "$depth" -gt 0 ]; do
                c=${rb:j:1}
                [ "$c" = "(" ] && depth=$((depth + 1))
                [ "$c" = ")" ] && depth=$((depth - 1))
                j=$((j + 1))
              done
              out+=";${rb:0:j};"; rb=${rb:j}
            done
          fi
        fi ;;
      *) out+=$ch ;;
    esac
  done
  DCWD_S=$out
}

delivery_cwd() {
  local cmd=$1 s rest t d applied=""
  shift
  DCWD_ERR=""
  s=${cmd#"${cmd%%[![:space:]]*}"}
  local re="^(cd|pushd)[[:space:]]+(\"([^\"]*)\"|'([^']*)'|([^[:space:];&|<>()\"'\`\$]+))[[:space:]]*(&&|;)"
  rest=$s
  if [[ $s =~ $re ]]; then
    t=${BASH_REMATCH[3]}${BASH_REMATCH[4]}${BASH_REMATCH[5]}
    rest=${s:${#BASH_REMATCH[0]}}
    if [ -n "${BASH_REMATCH[5]}" ]; then
      case $t in "~"|"~/"*) t=$HOME${t#\~} ;; esac
    fi
    case $t in
      ""|"~"*|*[\$\`\\*?[{]*) DCWD_ERR="\`cd $t\` names a directory this gate cannot resolve statically."; return 1 ;;
    esac
    cd -- "$t" 2>/dev/null || { DCWD_ERR="\`cd $t\`: the directory does not exist."; return 1; }
    applied=1
  fi
  # A cd in command position: after a separator, then any shell keywords or prefixes (`then cd`,
  # `do cd`, `time cd`, `! cd`, `command cd`, `builtin cd`). Quoted strings and heredoc bodies are
  # data and are dropped first, except the script of a `bash -c`.
  local re2=$'(^|[;&|({`]|\n)[[:space:]]*((if|then|else|elif|do|while|until|time|command|builtin|exec|!|-p)[[:space:]]+)*(cd|pushd)([[:space:]]|$)'
  _dcwd_scannable "$rest"
  if [[ $DCWD_S =~ $re2 ]]; then
    DCWD_ERR="the command changes directory somewhere other than as its first step (\`cd <path> && ...\`), so the repository it delivers from cannot be resolved statically."
    return 1
  fi
  for d in "$@"; do
    case $d in "~"|"~/"*) d=$HOME${d#\~} ;; esac
    case $d in
      ""|*[\$\`\\*?[{]*) DCWD_ERR="\`git -C $d\` names a directory this gate cannot resolve statically."; return 1 ;;
    esac
    cd -- "$d" 2>/dev/null || { DCWD_ERR="\`git -C $d\`: the directory does not exist."; return 1; }
    applied=1
  done
  [ -n "$applied" ] || return 0
  [ "$(git rev-parse --is-inside-work-tree 2>/dev/null)" = true ] && return 0
  DCWD_ERR="$PWD is not inside a git work tree."
  return 1
}
