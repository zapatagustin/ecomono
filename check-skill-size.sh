#!/usr/bin/env bash
# Claude Code reportedly truncates a skill body re-attached after a context compaction
# at 20,000 characters, silently dropping the tail — where the late gates of a long
# protocol live. Bytes are the stricter unit (>= characters), so the limit is checked
# in bytes: no skill may exceed it.
set -uo pipefail
cd "$(dirname "$0")"

limit=20000
fail=0

for skill in agent-skills/*/SKILL.md; do
  size=$(wc -c < "$skill")
  if [ "$size" -gt "$limit" ]; then
    echo "DRIFT — $skill is $size bytes, over the $limit-byte limit a re-attached skill body is cut at" >&2
    fail=1
  fi
done

[ $fail -eq 0 ] && echo "ok   every skill body is within $limit bytes"
exit "$fail"
