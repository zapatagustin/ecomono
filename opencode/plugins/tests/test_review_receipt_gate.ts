/**
 * Tests for the opencode half of the review receipt gate.
 *
 * What is under test is the TRANSLATION LAYER only — payload in, decision out, and
 * every fail-open path. The gate's own behaviour (hash formula, base resolution,
 * delivery detection, release valve) lives in the shell script and is covered by
 * `claude/hooks/test-review-receipt-gate.sh`; asserting it again here would be the
 * second copy of one contract that the plugin exists to avoid.
 *
 * The plugin locates its script through `$HOME`, so each case points HOME at a fixture
 * directory holding a stub at `.claude/hooks/review-receipt-gate.sh`. That is also
 * what proves the plugin resolves the path at call time rather than at import.
 *
 * One behaviour is not tested HERE: the EPIPE guard on the child's stdin, which only
 * faults in a process that has done nothing before the spawn. It has its own file,
 * `test_review_receipt_gate_epipe.ts`, and adding it to this one would make it
 * decorative — that is measured, see that file's header.
 */

import assert from "node:assert"
import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import * as mod from "../review-receipt-gate"
import plugin from "../review-receipt-gate"
import { fakeCtx, fire } from "./fake-ctx"

const roots: string[] = []

// --- the v2 module contract ---------------------------------------------------------

assert.deepStrictEqual(Object.keys(mod), ["default"], "the module must export only the v2 default definition")
assert.strictEqual(plugin.id, "review-receipt-gate")
assert.strictEqual(typeof plugin.setup, "function")

/** A fixture HOME whose gate script is `body`. Omit `body` to leave it absent. */
function fixture(body?: string) {
  const root = mkdtempSync(join(tmpdir(), "rrg-plugin-"))
  roots.push(root)
  const home = join(root, "home")
  const repo = join(root, "repo")
  mkdirSync(join(home, ".claude", "hooks"), { recursive: true })
  mkdirSync(repo, { recursive: true })
  if (body !== undefined) {
    writeFileSync(join(home, ".claude", "hooks", "review-receipt-gate.sh"), body, { mode: 0o755 })
  }
  return { root, home, repo }
}

type Fx = ReturnType<typeof fixture>

/** A v2 `execute.before` event for one tool call. */
const event = (input: any, tool = "shell") => ({ tool, sessionID: "s", agent: "build", messageID: "m", id: "c", input })

/**
 * Build the plugin against a fixture and fire its hook on one event. `env` is laid over
 * the isolation below for this call only, and every variable it touches is restored.
 */
async function fireHook(fx: Fx, ev: any, env: Record<string, string> = {}): Promise<Error | null> {
  // Isolates the SCRIPT's own git calls, not just the ones made directly in this file.
  // `runGate` (opencode/plugins/hook-runner/core.ts) spawns the script with `process.env`
  // minus the release valve, so it sees exactly what is set here. Before these were set,
  // the script's own `git diff` / `git merge-base` / `git config` read the operator's
  // real global config. Verified:
  // with `XDG_CONFIG_HOME` pointed at a config containing `[diff] noprefix = true`, the
  // script computed a different subject hash than the one this file computes
  // independently, and the suite failed on a wrong-reason assertion. `XDG_STATE_HOME`
  // keeps every fail-open case below from appending to the operator's real state log.
  const vars: Record<string, string> = {
    HOME: fx.home,
    XDG_CONFIG_HOME: join(fx.home, ".config"),
    XDG_STATE_HOME: join(fx.root, "state"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    ...env,
  }
  const saved = Object.keys(vars).map((k) => [k, process.env[k]] as const)
  Object.assign(process.env, vars)
  try {
    // project.directory is deliberately NOT the location directory, so every cwd
    // assertion below also proves the gate never runs in the project root.
    const { ctx, hooks, assertAwaited } = fakeCtx({ directory: fx.repo, projectDirectory: fx.root })
    assert.strictEqual(await plugin.setup(ctx), undefined, "setup must return nothing: there is nothing to clean up")
    assertAwaited()
    assert.deepStrictEqual(Object.keys(hooks), ["tool.execute.before"], "exactly one hook, execute.before")
    assert.strictEqual(hooks["tool.execute.before"]!.length, 1, "registered once")
    try {
      await fire(hooks, "tool.execute.before", ev)
      return null
    } catch (err) {
      return err as Error
    }
  } finally {
    for (const [k, v] of saved) {
      if (v === undefined) delete process.env[k]
      else process.env[k] = v
    }
  }
}

/** Run the hook on one call of `tool` (the `shell` tool unless named) with `input`. */
const runHook = (fx: Fx, input: any, tool = "shell", env: Record<string, string> = {}) =>
  fireHook(fx, event(input, tool), env)

const DENY = (reason: string) =>
  `#!/usr/bin/env bash\ncat >/dev/null\ncat <<'JSON'\n${JSON.stringify({
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    systemMessage: "blocked",
  })}\nJSON\n`

// --- a refusal reaches the agent -------------------------------------------------

{
  const fx = fixture(DENY("no receipt for these bytes"))
  const err = await runHook(fx, { command: "git push" })
  assert.ok(err, "a deny decision must abort the tool call")
  assert.strictEqual(err!.message, "no receipt for these bytes")
}

{
  // `ask` is the script's "armed but I cannot run" state. opencode has no third
  // outcome, so it blocks here — the documented asymmetry with the Claude hook.
  const fx = fixture(
    `#!/usr/bin/env bash\ncat >/dev/null\ncat <<'JSON'\n${JSON.stringify({
      hookSpecificOutput: { permissionDecision: "ask", permissionDecisionReason: "no base resolves" },
    })}\nJSON\n`,
  )
  const err = await runHook(fx, { command: "git push" })
  assert.ok(err, "an ask decision must also abort on opencode")
  assert.strictEqual(err!.message, "no base resolves")
}

{
  // A decision with no reason still has to say something actionable.
  const fx = fixture(
    `#!/usr/bin/env bash\ncat >/dev/null\ncat <<'JSON'\n${JSON.stringify({
      hookSpecificOutput: { permissionDecision: "deny" },
      systemMessage: "the fallback line",
    })}\nJSON\n`,
  )
  const err = await runHook(fx, { command: "git push" })
  assert.strictEqual(err!.message, "the fallback line")
}

{
  // Neither reason nor systemMessage. The real script always sets both, so this only
  // fires if the contract drifts — but a refusal with an empty message is a refusal the
  // agent cannot act on, and the branch had no coverage until a reviewer deleted the
  // literal and watched the suite stay green.
  const fx = fixture(
    `#!/usr/bin/env bash\ncat >/dev/null\ncat <<'JSON'\n${JSON.stringify({
      hookSpecificOutput: { permissionDecision: "deny" },
    })}\nJSON\n`,
  )
  const err = await runHook(fx, { command: "git push" })
  assert.ok(err, "a deny with no message must still abort")
  assert.match(err!.message, /refused this delivery/, "and must still say something actionable")
}

{
  // (a) The location directory, not the project's: `project.directory` is the VCS root,
  // and the shell tool runs in `location.directory`. `fireHook` sets them apart.
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\npwd > "$(dirname "$0")/cwd.txt"\n`)
  assert.strictEqual(await runHook(fx, { command: "git push" }), null)
  assert.strictEqual(
    readFileSync(join(fx.home, ".claude", "hooks", "cwd.txt"), "utf8").trim(),
    fx.repo,
    "with no workdir, the gate must run in location.directory, not project.directory",
  )
}

// --- the payload and cwd the script is given --------------------------------------

{
  const fx = fixture(`#!/usr/bin/env bash\ncat > "$(dirname "$0")/stdin.json"\npwd > "$(dirname "$0")/cwd.txt"\n`)
  const hooksDir = join(fx.home, ".claude", "hooks")
  const err = await runHook(fx, { command: "git -C x push origin master" })
  assert.strictEqual(err, null, "a script that prints nothing must allow")

  const payload = JSON.parse(readFileSync(join(hooksDir, "stdin.json"), "utf8"))
  assert.deepStrictEqual(
    payload,
    { tool_input: { command: "git -C x push origin master" } },
    "the payload must be the shape the Claude hook receives",
  )
  assert.strictEqual(
    readFileSync(join(hooksDir, "cwd.txt"), "utf8").trim(),
    fx.repo,
    "the script must run in the location directory, since it resolves the repo from cwd",
  )
}

// --- input.workdir overrides the location directory --------------------------------
//
// opencode's `shell` tool runs the command in `workdir` when the call sets one, not in
// the location directory — see the comment beside `cwd` in review-receipt-gate.ts.

{
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\npwd > "$(dirname "$0")/cwd.txt"\n`)
  const target = mkdtempSync(join(fx.root, "workdir-"))
  const err = await runHook(fx, { command: "git push", workdir: target })
  assert.strictEqual(err, null)
  assert.strictEqual(
    readFileSync(join(fx.home, ".claude", "hooks", "cwd.txt"), "utf8").trim(),
    target,
    "an absolute workdir must be used verbatim, not the location directory",
  )
}

{
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\npwd > "$(dirname "$0")/cwd.txt"\n`)
  mkdirSync(join(fx.repo, "sub"))
  const err = await runHook(fx, { command: "git push", workdir: "sub" })
  assert.strictEqual(err, null)
  assert.strictEqual(
    readFileSync(join(fx.home, ".claude", "hooks", "cwd.txt"), "utf8").trim(),
    join(fx.repo, "sub"),
    "a relative workdir must resolve against the location directory, not the process cwd",
  )
}

{
  // (b) and (c): a leading `~` is opencode's home — `OPENCODE_TEST_HOME` when set, which
  // is how opencode's own tests point it — and NOT `$HOME`, which `fireHook` sets to
  // `fx.home`, a different directory, so reading the wrong one fails here.
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\npwd > "$(dirname "$0")/cwd.txt"\n`)
  const cwdFile = join(fx.home, ".claude", "hooks", "cwd.txt")
  const home = { OPENCODE_TEST_HOME: fx.root }
  mkdirSync(join(fx.root, "sub"))
  assert.strictEqual(await runHook(fx, { command: "git push", workdir: "~/sub" }, "shell", home), null)
  assert.strictEqual(readFileSync(cwdFile, "utf8").trim(), join(fx.root, "sub"), "~/sub must expand against home")
  assert.strictEqual(await runHook(fx, { command: "git push", workdir: "~" }, "shell", home), null)
  assert.strictEqual(readFileSync(cwdFile, "utf8").trim(), fx.root, "~ must be home itself")
}

// --- what must never reach the script ---------------------------------------------

{
  const fx = fixture(`#!/usr/bin/env bash\ntouch "$(dirname "$0")/ran"\n`)
  const ran = join(fx.home, ".claude", "hooks", "ran")

  assert.strictEqual(await runHook(fx, { command: "git push" }, "read"), null)
  assert.ok(!existsSync(ran), "a non-shell tool must not spawn the gate")

  // v1's name for the tool. v2 has no `bash` tool, so a call by that name runs nothing.
  assert.strictEqual(await runHook(fx, { command: "git push" }, "bash"), null)
  assert.ok(!existsSync(ran), "a `bash` call must not spawn the gate")

  assert.strictEqual(await runHook(fx, { command: "" }), null)
  assert.ok(!existsSync(ran), "an empty command must not spawn the gate")

  assert.strictEqual(await runHook(fx, {}), null)
  assert.ok(!existsSync(ran), "a shell call with no command must not spawn the gate")

  assert.strictEqual(await runHook(fx, undefined), null)
  assert.ok(!existsSync(ran), "absent input must not spawn the gate")
}

// --- the hook is read-only ----------------------------------------------------------
//
// The host runs the call with the post-hook `e.input` and routes it by the post-hook
// `e.tool`, so a gate that wrote back, say, its resolved cwd would change what runs.

for (const [body, refused] of [
  [`#!/usr/bin/env bash\ncat >/dev/null\n`, false],
  [DENY("no receipt"), true],
] as const) {
  const fx = fixture(body)
  mkdirSync(join(fx.repo, "sub"))
  const ev = event({ command: "git push", workdir: "sub" })
  const snapshot = structuredClone(ev)
  assert.strictEqual(!!(await fireHook(fx, ev)), refused, "the case must actually allow or refuse")
  assert.deepStrictEqual(ev, snapshot, `the event must be unchanged after ${refused ? "a refusal" : "an allow"}`)
}

// --- the gate's environment --------------------------------------------------------

{
  // The exported release valve must not reach the script (see the header of
  // review-receipt-gate.ts): under the managed service it would hold the gate open for
  // every session. Everything else in the env must still reach it.
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\nenv > "$(dirname "$0")/env.txt"\n`)
  const err = await runHook(fx, { command: "git push" }, "shell", {
    ECOMONO_ALLOW_UNREVIEWED_PUSH: "1",
    RRG_PROBE: "kept",
  })
  assert.strictEqual(err, null)
  const env = readFileSync(join(fx.home, ".claude", "hooks", "env.txt"), "utf8").split("\n")
  assert.ok(env.includes("RRG_PROBE=kept"), "the rest of the env must still reach the gate")
  assert.ok(!env.some((l) => l.startsWith("ECOMONO_ALLOW_UNREVIEWED_PUSH=")), "the exported valve must be stripped")
  assert.ok(!existsSync(join(fx.root, "state")), "an allow must not write a fail-open line")
}

{
  // Fail-open lines go to the state file too: the managed service discards stderr.
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\necho 'not json at all'\n`)
  assert.strictEqual(await runHook(fx, { command: "git push" }), null)
  const log = readFileSync(join(fx.root, "state", "ecomono", "review-receipt-gate.log"), "utf8")
  assert.match(log, /^\S+ \[review-receipt-gate\] failing open: the gate printed something that is not JSON — /)
  assert.strictEqual(log.split("\n").length, 2, "one line per fail-open, in $XDG_STATE_HOME/ecomono")
  // An empty XDG_STATE_HOME counts as unset, as `${XDG_STATE_HOME:-...}` does.
  assert.strictEqual(await runHook(fx, { command: "git push" }, "shell", { XDG_STATE_HOME: "" }), null)
  assert.match(
    readFileSync(join(fx.home, ".local", "state", "ecomono", "review-receipt-gate.log"), "utf8"),
    /failing open/,
    "with no XDG_STATE_HOME the line goes under $HOME/.local/state",
  )
}

{
  // A state log that cannot be written must not change the outcome. A path under a
  // regular file makes the `mkdir` throw ENOTDIR, and the non-zero exit puts the
  // fail-open inside the execFile callback, where an escaping throw would skip
  // `settle("")` and leave the call pending forever, not refuse it. Raced against a
  // timer because that regression hangs: without one this file never exits.
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\nexit 7\n`)
  writeFileSync(join(fx.root, "afile"), "")
  const env = { XDG_STATE_HOME: join(fx.root, "afile", "x") }
  let timer: ReturnType<typeof setTimeout> | undefined
  const outcome = await Promise.race([
    runHook(fx, { command: "git push" }, "shell", env),
    new Promise((r) => (timer = setTimeout(r, 5_000, "still pending after 5s"))),
  ])
  clearTimeout(timer)
  assert.strictEqual(outcome, null, "an unwritable state log must still allow")
}

// --- every fail-open path ----------------------------------------------------------

{
  const fx = fixture() // no script at all
  assert.strictEqual(await runHook(fx, { command: "git push" }), null, "a missing script must allow")
}

{
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\necho 'not json at all'\n`)
  assert.strictEqual(await runHook(fx, { command: "git push" }), null, "unparseable output must allow")
}

{
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\necho '{"hookSpecificOutput":{"permissionDecision":"allow"}}'\n`)
  assert.strictEqual(await runHook(fx, { command: "git push" }), null, "any decision but deny/ask must allow")
}

{
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\necho '"a bare string"'\n`)
  assert.strictEqual(await runHook(fx, { command: "git push" }), null, "valid JSON of the wrong shape must allow")
}

{
  const fx = fixture(`#!/usr/bin/env bash\ncat >/dev/null\nexit 7\n`)
  assert.strictEqual(await runHook(fx, { command: "git push" }), null, "a non-zero exit must allow")
}

{
  // Not executable: execFile fails with EACCES, which is an environment failure.
  const fx = fixture()
  const script = join(fx.home, ".claude", "hooks", "review-receipt-gate.sh")
  writeFileSync(script, "#!/usr/bin/env bash\necho '{}'\n", { mode: 0o644 })
  assert.strictEqual(await runHook(fx, { command: "git push" }), null, "a non-executable script must allow")
}

// --- end to end, against the real script and a real armed repository --------------
//
// Everything above stubs the gate, which proves the translation and nothing about the
// port. This drives the actual `claude/hooks/review-receipt-gate.sh` through the
// plugin against a real git repository, which is the only assertion here that would
// catch the two halves not fitting together — a payload key the script does not read,
// a decision value the plugin does not recognise, output it cannot parse.

{
  const real = join(import.meta.dir, "..", "..", "..", "claude", "hooks", "review-receipt-gate.sh")
  assert.ok(existsSync(real), `the gate script must exist at ${real}`)

  const fx = fixture()
  symlinkSync(real, join(fx.home, ".claude", "hooks", "review-receipt-gate.sh"))

  // Overriding HOME alone does NOT isolate git: with no `~/.gitconfig` in the fixture
  // home it falls back to `$XDG_CONFIG_HOME/git/config`, which is the operator's real
  // global config. Reproduced on the machine this was written on — it leaked an identity
  // and a pager. Two of those settings break this block rather than merely colour it:
  // `commit.gpgsign=true` makes the commits below block on a pinentry prompt with no
  // timeout, hanging check.sh forever, and a global `core.autocrlf` or a diff `textconv`
  // changes the bytes `git diff` emits, so the subject hash stops matching the script's
  // and the test fails for a reason that has nothing to do with the plugin.
  //
  // That isolation used to cover only the `git` calls made directly below, through
  // `gitEnv` and `execFileSync`. It did NOT cover the gate SCRIPT itself, spawned by
  // `runHook` through `runGate` in opencode/plugins/hook-runner/core.ts, which builds the
  // script's env from ambient `process.env` — where only `HOME` was mutated. `fireHook` now sets
  // `GIT_CONFIG_GLOBAL`, `GIT_CONFIG_SYSTEM`, `GIT_CONFIG_NOSYSTEM` and
  // `XDG_CONFIG_HOME` on `process.env` itself, restoring them the way `HOME` already
  // was, so the spawned script gets the same isolation as the direct calls below.
  // Verified by reproducing the exact failure and confirming the fix removes it: with
  // `XDG_CONFIG_HOME` pointed at a config setting `[diff] noprefix = true`, this whole
  // file failed on a wrong-reason assertion before this fix and passes after it.
  const gitEnv = {
    ...process.env,
    HOME: fx.home,
    XDG_CONFIG_HOME: join(fx.home, ".config"),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  }
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: fx.repo, encoding: "utf8", env: gitEnv })

  git("init", "-q", "-b", "master")
  git("config", "user.email", "t@t")
  git("config", "user.name", "t")
  writeFileSync(join(fx.repo, "a.txt"), "one\n")
  git("add", "-A")
  git("commit", "-q", "--no-gpg-sign", "-m", "base")
  // A base that resolves and a diff that is not empty: the shape the gate demands a
  // receipt for. `ecomono.reviewBase` names it, so the candidate list is not guessed at.
  git("branch", "work-base")
  git("config", "ecomono.reviewBase", "work-base")
  writeFileSync(join(fx.repo, "a.txt"), "two\n")
  git("add", "-A")
  git("commit", "-q", "--no-gpg-sign", "-m", "change")

  const gitdir = join(fx.repo, ".git")
  const ecomono = join(gitdir, "ecomono")
  mkdirSync(join(ecomono, "receipts"), { recursive: true })

  // Unarmed: no marker, so the gate exits before it looks at anything.
  assert.strictEqual(
    await runHook(fx, { command: "git push origin master" }),
    null,
    "review mode off must allow — the marker is the kill switch",
  )

  writeFileSync(join(ecomono, "review-mode"), "")

  assert.strictEqual(
    await runHook(fx, { command: "git status" }),
    null,
    "a non-delivery must allow even in an armed repository",
  )

  const blocked = await runHook(fx, { command: "git push origin master" })
  assert.ok(blocked, "an armed repository with no receipt must refuse the push")
  assert.match(blocked!.message, /Refusing this delivery/, "the script's refusal text must reach the agent")
  assert.match(blocked!.message, /ecomono-judgment/, "the refusal must name the command that resolves it")

  // The delivery detector's non-obvious shapes, driven through the plugin rather than
  // asserted about the script: these are the ones a substring match let through.
  for (const cmd of ["git -C . push", "git --no-pager push", "gh -R o/r pr create", "glab mr create", "glab mr new --fill"]) {
    assert.ok(await runHook(fx, { command: cmd }), `must refuse: ${cmd}`)
  }

  // The leading-prefix release valve, end to end.
  assert.strictEqual(
    await runHook(fx, { command: "ECOMONO_ALLOW_UNREVIEWED_PUSH=1 git push origin master" }),
    null,
    "the documented override must stand the gate down",
  )

  // The exported form, end to end: the script honours it, so only the plugin's strip
  // keeps a valve exported into the service env from holding the gate open.
  assert.ok(
    await runHook(fx, { command: "git push origin master" }, "shell", { ECOMONO_ALLOW_UNREVIEWED_PUSH: "1" }),
    "an exported valve must not stand the gate down",
  )

  // A receipt for these exact bytes, written with the skill's formula.
  const mb = git("merge-base", "HEAD", "work-base").trim()
  const diff = execFileSync("git", ["diff", mb], { cwd: fx.repo, maxBuffer: 1 << 24, env: gitEnv })
  const hash = createHash("sha256").update(diff).digest("hex").slice(0, 12)

  writeFileSync(join(ecomono, "receipts", hash), "ESCALATED\n")
  const escalated = await runHook(fx, { command: "git push origin master" })
  assert.ok(escalated, "a non-approving receipt must refuse, not pass")
  assert.match(escalated!.message, /non-approving verdict/)

  writeFileSync(join(ecomono, "receipts", hash), "APPROVED\n")
  assert.strictEqual(
    await runHook(fx, { command: "git push origin master" }),
    null,
    "an APPROVED receipt for the delivered bytes must allow the push",
  )

  // Moving the bytes invalidates the receipt: the freeze is the point.
  writeFileSync(join(fx.repo, "a.txt"), "three\n")
  git("add", "-A")
  git("commit", "-q", "--no-gpg-sign", "-m", "after review")
  assert.ok(
    await runHook(fx, { command: "git push origin master" }),
    "a commit after the review must refuse — the receipt is bound to the reviewed bytes",
  )
}

for (const r of roots) rmSync(r, { recursive: true, force: true })
console.log("review-receipt-gate plugin: all assertions passed")
