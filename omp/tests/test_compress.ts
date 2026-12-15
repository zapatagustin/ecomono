// Bash compression and compaction style in the omp extension, driven through fake-pi. Plain assert script.
import { ISOLATED, dir, makeCtx, makePi, withEnv } from "./fake-pi.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { createRequire } from "node:module"
import { homedir } from "node:os"
import { join } from "node:path"
import { STYLE } from "../../opencode/plugins/cave-compress/core.ts"
import { REPO, ecomono } from "../extensions/ecomono/index.ts"

// The reference compressor: the extension must produce exactly what Claude's hook script produces.
const ref = createRequire(import.meta.url)(join(REPO, "claude/hooks/ecomono-compress.js"))

const statsFile = join(process.env.XDG_CACHE_HOME!, "ecomono-compress", "stats.jsonl")
const statsLines = () => (existsSync(statsFile) ? readFileSync(statsFile, "utf8").split("\n").filter(Boolean) : [])

const bigBody = Array.from({ length: 2000 }, (_, i) => `line ${i + 1}`).join("\n")
// What omp 19.6.1 appends after a bash body (omp: tools/bash.ts, tools/details/bash.ts, tools/output-meta-format.ts,
// exec/bash-executor.ts): the spill, the minimizer footer, the fork-shell and cwd notices, the clamp, the background,
// service and worktree notices of tools/bash.ts (pendingNotices, formatBackgroundNotice) and the exit code.
const NOTICE = [
  "",
  "[took 2.10s]",
  "[output summarized by the git filter; pipe through `| cat` for verbatim output]",
  "[raw output: local://3.log:raw]",
  "[timeout clamped: 900s \u2192 600s]",
  "[shell busy; state not kept]",
  "[jobs invisible to later calls]",
  "[ended by exit/errexit]",
  "[next call: cwd \u2192 /work, set -e off]",
  "[output incomplete: the shell stopped delivering output before the command finished, later output was lost; exit code 1 is still the command's own]",
  "[Full output was not saved completely (artifact write failed)]",
  "[timed out after 5s]",
  "[missing exit status]",
  "[aborted]",
  "[backgrounded as bg_1 (auto), deadline 300s total; result arrives as follow-up; never poll]",
  "[timeout ignored: use ready.timeout]",
  "[ready ignored: needs log or port]",
  "[ready ignored: needs name]",
  "[dropped stray `\\` after `<<EOF &&`]",
  "[ran as `omp worktree add`: CoW clone without .git or untracked .env]",
  "[pty unavailable; ran without]",
  "",
  "[exit code 1]",
].join("\n")
// The notices that read the same on omp 18 and 19 (spill reference, truncation, limits).
const KEPT = [
  "",
  "[Showing lines 1-1990 of 2000. Use :1991- to continue. Read local://3.log for full output]",
  "[Some lines truncated to 768 chars. Use local://3.log:raw:5-5 to read line 5 whole]",
  "[50 matches limit reached. Use limit=100 for more]",
  "[100 results limit reached (limit=500 clamped to the max of 100)]",
].join("\n")

const setup = (repo = REPO) => {
  const { pi, fire, calls } = makePi()
  ecomono({ repo })(pi)
  return { fire, calls, ctx: makeCtx() }
}
const bash = (text: string, over: Record<string, any> = {}) => ({
  toolName: "bash",
  toolCallId: "call-1",
  input: { command: "seq 2000" },
  content: [{ type: "text", text }],
  details: undefined,
  isError: false,
  ...over,
})

{
  // Registration: the events the extension owns so far (tool_call is the gates, covered by test_gates.ts).
  const { calls } = setup()
  assert.deepEqual(calls.on.map(([name]) => name), [
    "tool_call",
    "tool_result",
    "session.compacting",
    "before_subagent_spawn",
    "session_start",
    "before_agent_start",
    "session_shutdown",
  ])
}

{
  // (0) Characterization, ordered first: the notices that did not change between omp 18 and 19 stay verbatim.
  const { fire, ctx } = setup()
  const r = await fire("tool_result", bash(bigBody + "\n" + KEPT), ctx)
  assert.equal(r.content[0].text, ref.compressBash(bigBody, "seq 2000") + "\n" + KEPT)
}

{
  // (1) A long body with the notices omp appends: compressed, notices re-appended untouched, error flag kept.
  const { fire, ctx } = setup()
  const text = bigBody + "\n" + NOTICE
  const r = await fire("tool_result", bash(text, { isError: true }), ctx)
  const out: string = r.content[0].text
  assert.ok(out.length < text.length)
  assert.ok(out.includes("lines omitted"))
  assert.ok(out.endsWith(NOTICE), "the original notice block comes back exactly")
  assert.equal(out, ref.compressBash(bigBody, "seq 2000") + "\n" + NOTICE)
  assert.equal(r.isError, true)
  assert.equal(r.content.length, 1)
}

{
  // (2) A body ending in a one-line JSON array is not mistaken for a notice: it is compressed with the body.
  const { fire, ctx } = setup()
  const body = bigBody + "\n[1,2,3]"
  const tail = "\n\n[took 1.00s]"
  const r = await fire("tool_result", bash(body + tail), ctx)
  assert.equal(r.content[0].text, ref.compressBash(body, "seq 2000") + tail)
  assert.notEqual(r.content[0].text, ref.compressBash(bigBody, "seq 2000") + "\n[1,2,3]" + tail, "peeling would keep one more line")
}

{
  // (2b) The omp 18 notice strings no longer exist upstream: one at the end is body text and is compressed with it,
  // while the real notice behind it is still peeled.
  const { fire, ctx } = setup()
  for (const stale of ["Wall time: 2.1 seconds", "Command exited with code 1", "[raw output: artifact://3]", "Ran in a copy of the busy session shell; changes here won't persist."]) {
    const text = bigBody + "\n" + stale
    const r = await fire("tool_result", bash(text), ctx)
    assert.equal(r.content[0].text, ref.compressBash(text, "seq 2000"), stale)
    const behind = await fire("tool_result", bash(text + "\n[took 1.00s]"), ctx)
    assert.equal(behind.content[0].text, ref.compressBash(text, "seq 2000") + "\n[took 1.00s]", stale)
  }
}

{
  // (3) Eval-bridged results go back to a script and are never touched.
  const { fire, ctx } = setup()
  for (const id of ["js-bash-1", "prelude-1"]) assert.equal(await fire("tool_result", bash(bigBody, { toolCallId: id }), ctx), undefined)
}

{
  // (4) Other tools are never rewritten: read output feeds hashline anchors.
  const { fire, ctx } = setup()
  const r = await fire("tool_result", bash(bigBody, { toolName: "read", input: { path: "a.txt" }, details: { displayReadTargets: [] } }), ctx)
  assert.equal(r, undefined)
}

{
  // (5) ECOMONO_COMPRESS=off disables it, read per call.
  const { fire, ctx } = setup()
  await withEnv({ ECOMONO_COMPRESS: "off" }, async () => {
    assert.equal(await fire("tool_result", bash(bigBody), ctx), undefined)
  })
  assert.ok(await fire("tool_result", bash(bigBody), ctx), "back on once the variable is restored")
}

{
  // (6) Non-text parts survive, after the text, in their original order.
  const { fire, ctx } = setup()
  const image = { type: "image", data: "AAAA", mimeType: "image/png" }
  const r = await fire("tool_result", bash("", { content: [image, { type: "text", text: bigBody }] }), ctx)
  assert.equal(r.content.length, 2)
  assert.equal(r.content[0].type, "text")
  assert.ok(r.content[0].text.includes("lines omitted"))
  assert.deepEqual(r.content[1], image)
}

{
  // (7) A changed result appends exactly one stats line, under the isolated cache dir and not the real one.
  assert.ok(process.env.XDG_CACHE_HOME!.startsWith(ISOLATED))
  const realStats = join(homedir(), ".cache", "ecomono-compress", "stats.jsonl")
  const realSize = () => (existsSync(realStats) ? statSync(realStats).size : 0)
  const realBefore = realSize()
  const started = Date.now()
  const { fire, ctx } = setup()
  const before = statsLines().length
  const text = bigBody + "\n" + NOTICE
  assert.ok(await fire("tool_result", bash(text), ctx))
  const lines = statsLines()
  assert.equal(lines.length, before + 1)
  const rec = JSON.parse(lines.at(-1)!)
  assert.equal(rec.tool, "omp.bash")
  assert.equal(rec.in, bigBody.length, "stats measure the body, not the notices")
  assert.ok(rec.out < rec.in && rec.t >= started)
  // The real file can only grow from another live session, so look for this test's own record rather than a size.
  if (realSize() !== realBefore) {
    const mine = readFileSync(realStats, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => { try { return JSON.parse(l) } catch { return {} } })
      .filter((r) => r.tool === "omp.bash" && r.in === rec.in && r.out === rec.out && r.t >= started)
    assert.equal(mine.length, 0, "no stats line may reach the real ~/.cache")
  }
}

{
  // (8) Short output passes through: nothing returned, nothing logged.
  const { fire, ctx } = setup()
  const before = statsLines().length
  assert.equal(await fire("tool_result", bash("ok\n\n[took 1.00s]"), ctx), undefined)
  assert.equal(statsLines().length, before)
}

{
  // (9) A repo without the hook script: pass through, one warning however many results follow.
  const repo = dir("norepo")
  const { fire, calls, ctx } = setup(repo)
  assert.equal(await fire("tool_result", bash(bigBody), ctx), undefined)
  assert.equal(await fire("tool_result", bash(bigBody), ctx), undefined)
  assert.equal(calls.warn.length, 1)
  assert.ok(calls.warn[0].includes("ecomono-compress.js"))
}

{
  // (10) Compaction: the style text, unless compression is off.
  const { fire, ctx } = setup()
  assert.deepEqual(await fire("session.compacting", {}, ctx), { context: [STYLE] })
  await withEnv({ ECOMONO_COMPRESS: "off" }, async () => {
    assert.equal(await fire("session.compacting", {}, ctx), undefined)
  })
}

{
  // (11) Malformed events return undefined and never throw: a throw here would only be logged, but nothing
  // ecomono does may depend on that.
  const { fire, calls, ctx } = setup()
  const good = bash(bigBody)
  const { content: _c, ...noContent } = good
  const { input: _i, ...noInput } = good
  const { toolName: _t, ...noTool } = good
  for (const ev of [{ ...good, content: "not an array" }, { ...good, content: null }, noContent, noInput, { ...good, input: null }, noTool, {}, { toolName: "bash" }]) {
    assert.equal(await fire("tool_result", ev, ctx), undefined, JSON.stringify(Object.keys(ev)))
  }
  assert.equal(await fire("tool_result", undefined, ctx), undefined)
  assert.deepEqual(calls.warn, [], "safe() caught nothing: no handler threw")
}

{
  // (12) A throw inside the handler leaves the result as omp produced it and is logged. The throwing getter sits
  // inside content, which fake-pi passes by reference; on the event itself fake-pi's spread would hit it first.
  // The content split runs inside compression's own try, so it is a compression fault: a plain logger warning, no
  // fail-open line.
  const { fire, calls, ctx } = setup()
  const content = [
    {
      type: "text",
      get text(): string {
        throw new Error("text gone")
      },
    },
  ]
  assert.equal(await fire("tool_result", bash("", { content }), ctx), undefined)
  assert.ok(calls.warn.some((l) => l.startsWith("ecomono: bash compression failed") && l.includes("text gone")), calls.warn.join("\n"))
  assert.ok(!calls.warn.some((l) => l.includes("failing open")), calls.warn.join("\n"))
  assert.deepEqual(calls.failures, [])
}

{
  // (13) The command that produced the output is forwarded as the hint: compressJson keeps the keys the command
  // is known for (kubectl: metadata, spec, status). Every other case runs `seq 2000` on plain text, where the hint
  // changes nothing, so dropping the argument would go unnoticed. The three keys come last, past the 8 an unhinted
  // pass keeps. Past 50 lines, so that detectOutputFormat looks at it, and pretty-printed, since a one-line body cannot shrink.
  const { fire, ctx } = setup()
  const command = "kubectl get pod x -o json"
  const filler = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`field${i}`, `value ${i}`]))
  const body = JSON.stringify({ ...filler, metadata: { name: "x" }, spec: { replicas: 1 }, status: { phase: "Running" } }, null, 2)
  const r = await fire("tool_result", bash(body, { input: { command } }), ctx)
  assert.equal(r.content[0].text, ref.compressBash(body, command))
  assert.notEqual(ref.compressBash(body, command), ref.compressBash(body), "the fixture must be one where the hint matters")
  assert.ok(r.content[0].text.includes('"metadata"'), "the hinted key survived")
}

{
  // (14) A compressor that throws is a compression fault, not a gate fault: the result passes unchanged, the logger
  // gets a plain warning, and there is no fail-open line and no UI notice (those belong to a skipped gate).
  const repo = dir("throwing-repo")
  mkdirSync(join(repo, "claude/hooks"), { recursive: true })
  writeFileSync(
    join(repo, "claude/hooks/ecomono-compress.js"),
    'exports.compressBash = () => { throw new Error("squash broke") }\nexports.logStats = () => {}\n',
  )
  const { fire, calls } = setup(repo)
  const ctx = makeCtx({ hasUI: true })
  const log = join(process.env.XDG_STATE_HOME!, "ecomono", "tool-result.log")
  const size = () => (existsSync(log) ? statSync(log).size : 0)
  const before = size()
  assert.equal(await fire("tool_result", bash(bigBody), ctx), undefined)
  assert.equal(calls.warn.length, 1, calls.warn.join("\n"))
  assert.ok(calls.warn[0].startsWith("ecomono: bash compression failed") && calls.warn[0].includes("squash broke"), calls.warn[0])
  assert.ok(!calls.warn.some((l) => l.includes("failing open")), calls.warn.join("\n"))
  assert.deepEqual(ctx.recorded.notify, [])
  assert.equal(size(), before, "no state-log line: compression is not a skipped gate")
}

console.log("test_compress: all assertions passed")
