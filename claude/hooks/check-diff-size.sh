#!/usr/bin/env bash
# PreToolUse reminder: on `git push` / `gh pr create` / `glab mr create`, if the branch diff vs the
# default-branch merge-base exceeds THRESHOLD changed lines, remind (do NOT block)
# to run the review-4R agents first. Soft nudge by design — see notes below.
#
# ecomono: deliberately a reminder, not a wall. A client-side hook can be bypassed
# in one line, and the party it gates writes its own approval — real enforcement
# belongs in CI / branch protection. This catches the common case: forgetting.
set -euo pipefail

THRESHOLD=400

input=$(cat)
cmd=$(printf '%s' "$input" | jq -r '.tool_input.command // ""')
mode=$(printf '%s' "$input" | jq -r '.permission_mode // ""')

case "$cmd" in
  *"git push"*|*"git -C "*" push"*|*"gh pr create"*|*glab*"mr create"*|*glab*"mr new"*) ;;
  *) exit 0 ;;
esac

# Measure the repository the delivery runs from (`cd X && ...`, `git -C X push`), not the session's.
. "$(dirname "$(readlink -f "$0")")/delivery-cwd.sh" 2>/dev/null || exit 0
cdirs=()
cre='git(([[:space:]]+-C[[:space:]]+[^[:space:];&|]+)+)[[:space:]]+push'
if [[ $cmd =~ $cre ]]; then
  read -ra ct <<< "${BASH_REMATCH[1]//[\"\']/}"
  for ((k = 0; k < ${#ct[@]}; k++)); do [ "${ct[k]}" = -C ] && cdirs+=("${ct[k + 1]}"); done
fi
# ecomono: a reminder never prompts because it could not resolve the target: fall back to the
# session repo and judge the size there, as it always did.
session_dir=$PWD
delivery_cwd "$cmd" "${cdirs[@]}" || cd "$session_dir" || exit 0

git rev-parse --is-inside-work-tree >/dev/null 2>&1 || exit 0

# Base: the first candidate that resolves to a commit, in this order: ecomono.reviewBase; the
# @{upstream}, only when it tracks a branch of another name (a parent in a stack: a same-name
# upstream is the branch's own remote copy, and after merging master in, upstream...HEAD counts the
# merge's incoming master work); the target of origin/HEAD; origin/master, origin/main, master,
# main. Each is verified, so a dangling origin/HEAD or a bad reviewBase falls through.
cur=$(git symbolic-ref --quiet --short HEAD 2>/dev/null || true)
up=""
if [ -n "$cur" ]; then
  upname=$(git config --get "branch.$cur.merge" 2>/dev/null || true)
  [ -n "$upname" ] && [ "${upname#refs/heads/}" != "$cur" ] && up='@{upstream}'
fi
cands=("$(git config --get ecomono.reviewBase 2>/dev/null || true)" "$up"
  "$(git symbolic-ref --quiet --short refs/remotes/origin/HEAD 2>/dev/null || true)"
  origin/master origin/main master main)
base=""
for ref in "${cands[@]}"; do
  [ -n "$ref" ] && git rev-parse --verify --quiet "${ref}^{commit}" >/dev/null 2>&1 && { base="$ref"; break; }
done
[ -z "$base" ] && exit 0   # no base to compare against -> allow

# ecomono: a failing diff (unrelated histories) must not kill the hook: count nothing, stay silent.
lines=$({ git diff --numstat "${base}...HEAD" 2>/dev/null || true; } | awk '{a+=$1; d+=$2} END{print a+d+0}')
lines=${lines:-0}

[ "$lines" -le "$THRESHOLD" ] && exit 0

reason="Branch diff is ${lines} changed lines (> ${THRESHOLD}). Before pushing/opening the PR, run the review-4R agents in parallel: ecomono-r1-risk, ecomono-r3-reliability, ecomono-r4-resilience, ecomono-r2-readability."
msg="⚠ Large diff (${lines} lines > ${THRESHOLD}). Review-4R recommended before push/PR."

# Three signals: permission "ask" + additionalContext + systemMessage. None block.
#
# The "ask" is honored under bypassPermissions too — measured with `claude -p --settings`
# against secret-access-gate.sh, which returns the same decision, where the gated command
# never ran. In a non-interactive run there is nobody to answer it, so it lands as a block;
# harmless here, since this gate fires only on `git push` / `gh pr create` and a headless
# run of either should stop and let a human look at a 400-line diff anyway.
#
# Under bypassPermissions the "ask" is dropped and the gate is advisory: that mode is the
# user's choice of a session with no prompts, and a hook that reinstates one on every large
# push is the thing they turned off. The reason still reaches the model as additionalContext
# and the banner still shows; the command runs, so the text says so instead of "before
# pushing". Payloads without `permission_mode` (older Claude Code, the omp runner) read as
# "not bypass" and keep the prompt.
ask=true
if [ "$mode" = bypassPermissions ]; then
  ask=false
  reason="Branch diff is ${lines} changed lines (> ${THRESHOLD}) and the command ran without a prompt (bypassPermissions, where this gate is advisory). Run the review-4R agents now, in parallel — ecomono-r1-risk, ecomono-r3-reliability, ecomono-r4-resilience, ecomono-r2-readability — and deliver their findings as a follow-up."
  msg="⚠ Large diff (${lines} lines > ${THRESHOLD}) ran without a prompt (bypassPermissions). Review-4R recommended."
fi
jq -cn --argjson ask "$ask" --arg r "$reason" --arg m "$msg" '{
  hookSpecificOutput: ({hookEventName: "PreToolUse", additionalContext: $r}
    + (if $ask then {permissionDecision: "ask", permissionDecisionReason: $r} else {} end)),
  systemMessage: $m
}'
