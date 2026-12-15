#!/usr/bin/env bash
# Runnable check for check-diff-size.sh. No framework: a throwaway repo with a 401-line
# branch diff, real PreToolUse payloads on stdin, assertions on the decision. Silent off a
# delivery and below the threshold; "ask" above it; advisory (no permissionDecision) under
# bypassPermissions, where the reason has to say the command ran.
set -uo pipefail
gate="$(cd "$(dirname "$0")" && pwd)/check-diff-size.sh"
fail=0
tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
repo="$tmp/repo"
git init -q -b master "$repo"
g() { git -C "$repo" -c user.email=t@t -c user.name=t "$@"; }
: > "$repo/f.txt"; g add f.txt; g commit -q -m base
g checkout -q -b feat
seq 1 401 > "$repo/f.txt"; g commit -q -am big

# decision <command> -> "allow" when the gate stays silent, else "<decision>:<reason>".
# MODE=<permission_mode> adds that field to the payload; no decision reads "advisory:<context>".
decision() {
  local out
  out=$(cd "${2:-$repo}" && jq -nc --arg c "$1" --arg pm "${MODE:-}" \
    '{tool_name:"Bash",tool_input:{command:$c}} + (if $pm == "" then {} else {permission_mode:$pm} end)' | "$gate")
  [ -z "$out" ] && { echo allow; return; }
  printf '%s' "$out" \
    | jq -r '(.hookSpecificOutput.permissionDecision // "advisory") + ":" + (.hookSpecificOutput.permissionDecisionReason // .hookSpecificOutput.additionalContext)'
}
check() { # check <label> <command> <extended-regex the decision must match> [cwd]
  local got; got=$(decision "$2" "${4:-$repo}")
  if printf '%s' "$got" | grep -Eq "$3"; then echo "ok   $1"; else echo "FAIL $1 — got: ${got:0:120}"; fail=1; fi
}

check "not a delivery: silent"             'git status'    '^allow$'
check "large diff asks on git push"        'git push'      '^ask:.*401 changed lines'
check "large diff asks on gh pr create"    'gh pr create'  '^ask:'
check "large diff asks on glab mr create" 'glab mr create' '^ask:'
check "large diff asks on glab mr new"    'glab mr new'    '^ask:'
check "large diff asks on glab -R mr create" 'glab -R g/r mr create' '^ask:'
check "large diff asks under env"         'env X=1 glab mr create' '^ask:'
check "glab mr list is silent"            'glab mr list'   '^allow$'
MODE=default           check "default mode still asks"            'git push' '^ask:'
MODE=bypassPermissions check "advisory under bypassPermissions"   'git push' '^advisory:'
MODE=bypassPermissions check "advisory reason says the command ran" 'git push' 'ran without a prompt'
seq 1 10 > "$repo/f.txt"; g commit -q -am small
check "small diff: silent"                 'git push'      '^allow$'

# The repository measured is the one the command delivers from, not the session's. $repo is
# small now; $big carries the 401-line diff, so judging `cd $big && ...` in $repo stays silent.
big="$tmp/big"
git init -q -b master "$big"
bg() { git -C "$big" -c user.email=t@t -c user.name=t "$@"; }
: > "$big/f.txt"; bg add f.txt; bg commit -q -m base
bg checkout -q -b feat; seq 1 401 > "$big/f.txt"; bg commit -q -am big
check "cd into the large repo asks"            "cd $big && git push"           '^ask:.*401 changed lines'
check "cd with a semicolon"                    "cd $big; git push"             '^ask:.*401 changed lines'
check "quoted path"                            "cd \"$big\" && git push"       '^ask:.*401 changed lines'
check "relative path"                          'cd ../big && git push'         '^ask:.*401 changed lines'
check "pushd"                                  "pushd $big && gh pr create"    '^ask:.*401 changed lines'
check "git -C into the large repo"             "git -C $big push"              '^ask:.*401 changed lines'
check "large session, cd into the small repo"  "cd $repo && git push"          '^allow$' "$big"
check "large session, git -C small repo"       "git -C $repo push"             '^allow$' "$big"
# A target it cannot resolve never prompts: this is a reminder, so it falls back to the session
# repo and judges the size there, as it always did. Small session: silent. Large session: asks 401.
for f in 'cd $X && git push' 'cd "$(git rev-parse --show-toplevel)" && git push' 'git push && cd ..' \
  "echo hi && cd $big && git push" "cd $tmp && git push" "if true; then cd $big; git push; fi" \
  "time cd $big && git push" "bash -c 'cd $big && git push'" "sh -c \"cd $big; git push\""; do
  check "unresolvable, small session: silent: ${f:0:30}" "$f" '^allow$'
  check "unresolvable, large session: measured there: ${f:0:30}" "$f" '^ask:.*401 changed lines' "$big"
done
check "cd mentioned in a quoted message is not a cd" "git commit -m 'a; cd b' && git push" '^allow$'
MODE=bypassPermissions check "unresolvable, large session: advisory" 'cd $X && git push' '^advisory:.*401' "$big"

# The base is the one the receipt gate prefers (ecomono.reviewBase, origin/HEAD, origin/master,
# master), never a stale local master. $stale: origin/master moved on by a 401-line commit that
# local master lacks; feat sits on origin/master and adds 10 lines. Counting against the stale
# local master would report 411 already-merged-plus-new lines.
orig="$tmp/origin.git"; seed="$tmp/seed"; stale="$tmp/stale"
git init -q --bare -b master "$orig"
git init -q -b master "$seed"
sg() { git -C "$seed" -c user.email=t@t -c user.name=t "$@"; }
: > "$seed/f.txt"; sg add f.txt; sg commit -q -m base; sg remote add origin "$orig"; sg push -q origin master
git clone -q "$orig" "$stale"
seq 1 401 > "$seed/m.txt"; sg add m.txt; sg commit -q -m merged; sg push -q origin master
zg() { git -C "$stale" -c user.email=t@t -c user.name=t "$@"; }
zg fetch -q
zg checkout -q --no-track -b feat origin/master
seq 1 10 > "$stale/n.txt"; zg add n.txt; zg commit -q -m small
check "stale local master: measured against origin/HEAD" 'git push' '^allow$' "$stale"
zg config ecomono.reviewBase master
check "ecomono.reviewBase wins over origin/HEAD"         'git push' '^ask:.*411 changed lines' "$stale"
zg config --unset ecomono.reviewBase

# Base selection, one real repo per case. ug <repo> <git args> runs git in that repo.
ug() { local r=$1; shift; git -C "$r" -c user.email=t@t -c user.name=t "$@"; }
mkbase() { # mkbase <dir> <branch>: bare origin, <dir> with origin/<branch> fetched, origin/HEAD unset
  git init -q --bare -b "$2" "$1.git"; git init -q -b "$2" "$1.seed"
  : > "$1.seed/f.txt"; ug "$1.seed" add f.txt; ug "$1.seed" commit -q -m base
  ug "$1.seed" remote add origin "$1.git"; ug "$1.seed" push -q origin "$2"
  git init -q -b "$2" "$1"; ug "$1" remote add origin "$1.git"; ug "$1" fetch -q origin
  ug "$1" symbolic-ref --delete refs/remotes/origin/HEAD 2>/dev/null   # newer git sets it on fetch
  ug "$1" checkout -q --no-track -b feat "origin/$2"
}
big401() { seq 1 401 > "$1/b.txt"; ug "$1" add b.txt; ug "$1" commit -q -m big; }

nr="$tmp/norem"; git init -q -b main "$nr"; : > "$nr/f.txt"; ug "$nr" add f.txt; ug "$nr" commit -q -m base
ug "$nr" checkout -q -b feat; big401 "$nr"
check "main repo, no remote: warns"                     'git push' '^ask:.*401 changed lines' "$nr"

om="$tmp/origmain"; mkbase "$om" main; big401 "$om"
check "origin/main, origin/HEAD unset: warns"           'git push' '^ask:.*401 changed lines' "$om"
ug "$om" symbolic-ref refs/remotes/origin/HEAD refs/remotes/origin/gone
check "dangling origin/HEAD falls through: warns"       'git push' '^ask:.*401 changed lines' "$om"
ug "$om" config ecomono.reviewBase nope
check "unresolvable reviewBase falls through: warns"    'git push' '^ask:.*401 changed lines' "$om"

# A pushed branch's @{upstream} is its own remote copy: after merging master in, upstream...HEAD
# counts the merge's incoming master work (the 463-vs-382 report). origin/master is the base.
own="$tmp/own"; mkbase "$own" master
seq 1 10 > "$own/n.txt"; ug "$own" add n.txt; ug "$own" commit -q -m small
ug "$own" push -q -u origin feat
seq 1 405 > "$own.seed/m.txt"; ug "$own.seed" add m.txt; ug "$own.seed" commit -q -m merged; ug "$own.seed" push -q origin master
ug "$own" fetch -q; ug "$own" merge -q --no-edit origin/master
check "own remote copy as upstream is not the base"     'git push' '^allow$' "$own"

# A stack: the upstream is the parent branch, a different name, so it is the base.
stk="$tmp/stack"; mkbase "$stk" master
ug "$stk" checkout -q -b parent; big401 "$stk"
ug "$stk" checkout -q -b child; seq 1 10 > "$stk/n.txt"; ug "$stk" add n.txt; ug "$stk" commit -q -m small
ug "$stk" branch -q --set-upstream-to=parent
check "stacked branch measured against its parent"      'git push' '^allow$' "$stk"

# glab behind a cd is measured in the repository it names, like git push.
check "glab mr create after cd: big repo"   "cd $big && glab mr create" '^ask:.*401 changed lines'
check "glab mr new after cd: small repo"    "cd $repo && glab mr new"   '^allow$' "$big"

exit $fail
