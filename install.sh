#!/usr/bin/env bash
#
# ecomono installer — lays down the Claude Code + opencode + omp (oh-my-pi) config on
# any Linux.
# Idempotent: re-running only refreshes symlinks and never clobbers a runtime
# settings.json. NixOS is handled by the flake, not this script.
#
#   ./install.sh
#
# Env overrides:
#   ECOMONO_SKIP_PLUGINS=1          skip claude plugin/mcp registration (omp's mcp.json
#                                   entries are written regardless)
#   PI_CODING_AGENT_DIR / PI_CONFIG_DIR   where the omp config goes, as omp itself reads
#                                   them (default ~/.omp/agent)

REPO="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# shellcheck source=lib/common.sh
. "$REPO/lib/common.sh"

CLAUDE="$HOME/.claude"
OC="$HOME/.config/opencode"
AGENTS="$HOME/.agents/skills"

detect_os
OS_ID="${ECOMONO_TARGET:-$OS_ID}"   # override detection (e.g. unrecognized distro)
log "ecomono installer — os=$OS_ID arch=$(uname -m)"

if [ "$OS_ID" = nixos ]; then
  cat <<'EOF'
NixOS detected. This installer writes into ~/.claude, ~/.config/opencode and
~/.omp/agent, which home-manager owns — don't run it here. Instead consume the flake:

  inputs.ecomono.url = "github:zapatagustin/ecomono";
  # then import ecomono.homeModules.default in your home-manager config

See the README "NixOS" section.
EOF
  exit 0
fi

# ---- 1. config --------------------------------------------------------------
log "linking Claude Code config -> $CLAUDE"
link "$REPO/claude/CLAUDE.md" "$CLAUDE/CLAUDE.md"
for d in agents commands hooks output-styles themes; do
  link "$REPO/claude/$d" "$CLAUDE/$d"
done
# One skill tree: agent-skills/ children land in ~/.claude/skills.
link_children "$REPO/agent-skills"  "$CLAUDE/skills"
# Same tree also at ~/.agents/skills (opencode + CLAUDE.md refs).
link_children "$REPO/agent-skills"  "$AGENTS"
# Same tree also at ~/.config/opencode/skills (SDD orchestrator + phase agent refs).
link_children "$REPO/agent-skills"  "$OC/skills"
# settings.json is runtime-mutated by Claude Code — seed once, never overwrite.
if [ -e "$CLAUDE/settings.json" ]; then
  info "settings.json exists — left untouched (template: claude/settings.template.json)"
else
  cp "$REPO/claude/settings.template.json" "$CLAUDE/settings.json"
  info "wrote $CLAUDE/settings.json from template"
fi

log "linking opencode config -> $OC"
link "$REPO/opencode/AGENTS.md"    "$OC/AGENTS.md"
link "$REPO/opencode/opencode.json" "$OC/opencode.json"
# package.json is copied, not linked: opencode rewrites it on every start
# (re-pins @opencode-ai/plugin to its own version), and through a link that
# would dirty the repo on each upgrade. Re-copied only when the repo file
# changes (tracked by package.json.seed); opencode owns the pin in between.
if [ -L "$OC/package.json" ] || [ ! -e "$OC/package.json" ] || ! cmp -s "$REPO/opencode/package.json" "$OC/package.json.seed"; then
  rm -f "$OC/package.json"
  cp "$REPO/opencode/package.json" "$OC/package.json"
  cp "$REPO/opencode/package.json" "$OC/package.json.seed"
fi
link "$REPO/opencode/commands"     "$OC/commands"
link "$REPO/opencode/tui-plugins"  "$OC/tui-plugins"
# cli.json embeds an absolute plugin path (JSON can't expand $HOME) -> patch it.
copy_patched "$REPO/opencode/cli.json" "$OC/cli.json"
# plugins/ must stay a writable real dir (opencode installs node_modules there);
# link each entry individually, mirroring the Nix layout.
link_children "$REPO/opencode/plugins" "$OC/plugins" required

# omp's default-profile agent dir, resolved the way omp itself does (pi-utils dirs.ts):
# PI_CODING_AGENT_DIR overrides the whole path, otherwise $HOME/${PI_CONFIG_DIR:-.omp}/agent.
# ecomono: named profiles are not handled. With OMP_PROFILE/PI_PROFILE omp reads
# $HOME/${PI_CONFIG_DIR:-.omp}/profiles/<name>/agent and ignores PI_CODING_AGENT_DIR;
# upgrade path: branch on that variable here.
OMP="${PI_CODING_AGENT_DIR:-$HOME/${PI_CONFIG_DIR:-.omp}/agent}"
log "linking omp config -> $OMP"
install_omp_config "$OMP"

# ---- 3. prerequisites (check only; distro package managers own these) -------
log "checking prerequisites"
pkg_hint() {
  case "$OS_ID $OS_LIKE" in
    *arch*)            echo "sudo pacman -S $1" ;;
    *debian*|*ubuntu*) echo "sudo apt install $1" ;;
    *)                 echo "install '$1' via your package manager" ;;
  esac
}
if have node;     then info "node ✓";     else warn "node missing — $(pkg_hint nodejs)"; fi
if have claude;   then info "claude ✓";   else warn "claude missing — npm i -g @anthropic-ai/claude-code"; fi
if have opencode; then info "opencode ✓"; else warn "opencode missing — curl -fsSL https://opencode.ai/install | bash"; fi
if have omp;      then info "omp ✓";      else warn "omp missing (optional) — https://github.com/can1357/oh-my-pi"; fi
if have jq;       then info "jq ✓";       else warn "jq missing — $(pkg_hint jq) (the bash, review and judge gates fail open without it)"; fi
# bun runs ecomono-memory (opencode plugin + Claude Code MCP server).
BUN="$(command -v bun 2>/dev/null || { [ -x "$HOME/.bun/bin/bun" ] && echo "$HOME/.bun/bin/bun"; })"
if [ -n "$BUN" ]; then info "bun ✓"; else warn "bun missing — curl -fsSL https://bun.sh/install | bash (needed for ecomono-memory)"; fi
# The committed MCP server bundle, registered for Claude (step 4) and for omp (step 4b).
MEMORY_MCP="$REPO/opencode/plugins/storage/mcp-server.js"

# ---- 3b. ecomono-memory deps (node_modules for the plugin + MCP server) -----
if [ -n "$BUN" ]; then
  log "installing ecomono-memory deps (bun install)"
  ( cd "$REPO/opencode" && "$BUN" install ) >/dev/null 2>&1 \
    || warn "bun install failed in opencode/ (retry: cd $REPO/opencode && bun install)"
fi

# ---- 4. Claude plugins + MCP servers (idempotent, non-fatal) ----------------
if [ "${ECOMONO_SKIP_PLUGINS:-}" = 1 ]; then
  info "skipping Claude plugin/mcp registration (ECOMONO_SKIP_PLUGINS=1)"
elif have claude; then
  log "registering Claude plugins + MCP servers"
  # Retire the superpowers plugin: its four load-bearing process skills now ship
  # from agent-skills/ as ecomono-brainstorm, ecomono-plan, ecomono-tdd and
  # ecomono-debug, under our own guidelines. Leaving it installed costs 15 skill
  # listings plus a SessionStart hook that re-injects a
  # skill-discovery rule CLAUDE.md already states.
  if claude plugin list 2>/dev/null | grep -q superpowers; then
    log "retiring the superpowers plugin (its process skills now ship in agent-skills/)"
    claude plugin uninstall superpowers@claude-plugins-official >/dev/null 2>&1 \
      || warn "could not uninstall superpowers (retry: claude plugin uninstall superpowers@claude-plugins-official)"
  fi

  # Reconciles rather than skipping on presence: the version below is a pin, and a
  # bump has to reach machines that already registered an older one.
  ensure_context7_mcp

  # Retire the Gentleman-Programming engram plugin before registering ours: it
  # serves the same mem_* tools from the old Go binary, so leaving it installed
  # means two memory stores answering at once. Uninstalling is also the only way
  # to clear "engram@engram" out of settings.json, which we seed once and never
  # overwrite. Its data is not lost — storage/db.ts imports ~/.engram/engram.db
  # on first run.
  if claude plugin list 2>/dev/null | grep -q engram; then
    log "retiring the old engram plugin (superseded by ecomono-memory)"
    claude plugin uninstall engram@engram >/dev/null 2>&1 \
      || warn "could not uninstall the engram plugin (retry: claude plugin uninstall engram@engram)"
    claude plugin marketplace remove engram >/dev/null 2>&1 || true
  fi
  # Earlier ecomono versions registered this same bundle under the name "engram".
  if claude mcp get engram >/dev/null 2>&1; then
    remove_mcp engram \
      && info "removed the old engram mcp entry (now ecomono-memory)" \
      || warn "could not remove the old engram mcp (retry: claude mcp remove -s user engram)"
  fi

  # ecomono-memory = our native bun MCP server. Self-contained bundle: runs with
  # just bun, no node_modules.
  # Both halves of this command move: bun's path on a toolchain change, the bundle's
  # whenever the repo is cloned somewhere else. flake.nix reasoned its way to comparing
  # them for exactly this reason; the non-Nix path — the more common one — kept skipping
  # on presence and would have gone on launching whatever it was first registered with.
  if [ -n "$BUN" ]; then
    ensure_mcp ecomono-memory "$BUN" "$MEMORY_MCP"
  else
    warn "skipping ecomono-memory mcp — bun not found (install bun, then: claude mcp add --scope user ecomono-memory -- bun $MEMORY_MCP)"
  fi

  # claude/plugins is a folder marketplace; it lists no plugin now. The git pane mod (panel) is gone: an
  # install left from before is removed (uninstall by id works with or without the marketplace, measured on
  # Claude Code 2.1.329). The marketplace stays registered only as a shortcut.
  # ecomono: an empty marketplace registered for nothing. Once no install still carries panel@ecomono or
  # org-todo@ecomono, drop this registration and claude/plugins, cleaning up with
  # `claude plugin marketplace remove ecomono` (which also uninstalls its plugins).
  if ! claude plugin marketplace list 2>/dev/null | grep -q '❯ ecomono$'; then
    claude plugin marketplace add "$REPO/claude/plugins" >/dev/null 2>&1 \
      || warn "could not add the ecomono marketplace (retry: claude plugin marketplace add $REPO/claude/plugins)"
  fi
  if claude plugin list 2>/dev/null | grep -q '❯ panel@ecomono$'; then
    claude plugin uninstall panel@ecomono --scope user >/dev/null 2>&1 \
      || warn "could not remove the stale panel (retry: claude plugin uninstall panel@ecomono)"
  fi
  # The mod was named org-todo until its todo tab was dropped: an install left from then is removed.
  if claude plugin list 2>/dev/null | grep -q '❯ org-todo@ecomono$'; then
    claude plugin uninstall org-todo@ecomono --scope user >/dev/null 2>&1 \
      || warn "could not remove the stale org-todo (retry: claude plugin uninstall org-todo@ecomono)"
  fi
else
  info "claude not on PATH — skipping plugin/mcp registration"
fi

# ---- 4b. omp MCP servers (idempotent, non-fatal) ----------------------------
# Outside the block above on purpose: ECOMONO_SKIP_PLUGINS documents itself as skipping
# CLAUDE registration, and omp needs no claude binary. Runs whether or not omp is
# installed yet, so installing it later needs no re-run. mcp.json stays a real file that
# omp's dashboard may write to; ensure_omp_mcp only upserts command and args.
log "registering omp MCP servers -> $OMP/mcp.json"
if [ -n "$BUN" ]; then
  ensure_omp_mcp "$OMP/mcp.json" ecomono-memory "$BUN" "$MEMORY_MCP"
else
  warn "skipping omp ecomono-memory mcp — bun not found (install bun and re-run, or add it to $OMP/mcp.json by hand: command bun, args [\"$MEMORY_MCP\"])"
fi
ensure_omp_mcp "$OMP/mcp.json" context7 "${CONTEXT7_MCP[@]}"

log "done."
