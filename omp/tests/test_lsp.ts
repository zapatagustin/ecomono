// The lsp tool gate of the omp extension (docs/DESIGN.md, omp target > Handler contracts: the lsp tool), driven through
// fake-pi. Plain assert script. The gate matches path strings; a fixture directory exists only where the gate lists one.
import { dir, makeCtx, makePi } from "./fake-pi.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { REPO, ecomono } from "../extensions/ecomono/index.ts"

const { pi, fire, calls } = makePi()
ecomono({ repo: REPO, hooksDir: dir("hooks") })(pi)
const cwd = dir("cwd")
const ctx = makeCtx({ cwd })
const call = (input: unknown) => fire("tool_call", { toolName: "lsp", toolCallId: "c", input }, ctx)
const result = (text: string, details: unknown = { action: "references", success: true, request: { file: "a.ts" } }) =>
  fire("tool_result", { toolName: "lsp", toolCallId: "c", input: {}, content: [{ type: "text", text }], details }, ctx)

// ---- tool_call: `file` is the file omp opens, for every action ---------------------------------------------------

const fileActions = ["diagnostics", "definition", "type_definition", "implementation", "references", "symbols", "code_actions", "capabilities", "reload", "request"]
for (const action of fileActions) {
  if (action !== "request") assert.equal(await call({ action, file: "src/a.ts", line: 1, symbol: "x" }), undefined, `${action}: an allowed file passes`)
  for (const file of [".env", "@.env", "~/.ssh/id_ed25519", "secrets/k.ts", "sub/../credentials.json", '".env"']) {
    const r = await call({ action, file })
    assert.equal(r?.block, true, `${action} ${file}`)
    if (action !== "request") assert.match(r.reason, /opencode\/opencode\.json/, `${action} ${file}`)
  }
}
assert.equal((await call({ action: "DEFINITION", file: ".env" }))?.block, true, "the action is read in any case, as omp's approval does")
for (const action of ["status", "reload"]) assert.equal(await call({ action }), undefined, `${action} without a file passes`)
assert.equal(await call({ action: "symbols", file: "*", query: "x" }), undefined, "workspace scope passes")
assert.equal(await call({ action: "diagnostics", file: "*" }), undefined)

// hover prints the literal types of the symbol (`const KEY: "sk-..."`), with no path to judge: denied, definition stays
for (const file of ["src/a.ts", ".env"]) {
  const r = await call({ action: "hover", file, line: 1, symbol: "KEY" })
  assert.equal(r?.block, true, `hover ${file}`)
  assert.match(r.reason, /lsp hover/)
}

// diagnostics: `;` list and glob, as resolveDiagnosticTargets reads them (omp: lsp/utils.ts:475-528)
assert.equal(await call({ action: "diagnostics", file: "a.ts;b.ts" }), undefined)
assert.equal((await call({ action: "diagnostics", file: "a.ts; .env" }))?.block, true, "a denied entry of a list")
assert.equal((await call({ action: "diagnostics", file: "a.ts;secrets/x.ts;b.ts" }))?.block, true)
assert.equal(await call({ action: "diagnostics", file: "src/**/*.ts" }), undefined, "a glob is judged by the files its result lists")

// over-long and malformed input fails closed or passes as typed, never throws
const long = await call({ action: "definition", file: "a/".repeat(2100) })
assert.equal(long?.block, true)
assert.match(long.reason, /has too many or too long paths to check/)
assert.equal(await call({ action: "definition", file: 5 }), undefined, "a non-string file is omp's schema error, not a path")

// ---- tool_call: the ops that write -------------------------------------------------------------------------------

// rename_file: `file` is the source, `new_name` the destination; a bare name stays next to the source (lsp/tool.ts:775-779)
// without apply:false the import rewrites of the servers are written, to files only they know (tool.ts:983)
for (const apply of [undefined, true, null, "false", 0]) {
  const r = await call({ action: "rename_file", file: "src/a.ts", new_name: "src/b.ts", ...(apply === undefined ? {} : { apply }) })
  assert.equal(r?.block, true, `rename_file apply=${String(apply)}`)
  assert.match(r.reason, /lsp rename_file/)
}
assert.equal(await call({ action: "rename_file", file: "src/a.ts", new_name: "src/b.ts", apply: false }), undefined, "the preview")
assert.equal(await call({ action: "rename_file", file: "src/a.ts", new_name: "b.ts", apply: false }), undefined)
for (const input of [
  { file: ".env", new_name: "b" },
  { file: ".env", new_name: "x/b" },
  { file: "a.ts", new_name: ".env" },
  { file: "a.ts", new_name: "x/.env" },
  { file: "a.ts", new_name: "@.env" },
  { file: "a.ts", new_name: "~/.ssh/k" },
  { file: "secrets/a.ts", new_name: "b.ts" },
  { file: "a.ts", new_name: "secrets/b.ts" },
  { file: "sub/a.ts", new_name: ".env" }, // bare: sub/.env
]) {
  const r = await call({ action: "rename_file", apply: false, ...input })
  assert.equal(r?.block, true, JSON.stringify(input))
  assert.match(r.reason, /opencode\/opencode\.json/)
}
assert.equal((await call({ action: "rename_file", file: "a.ts", new_name: "x".repeat(5000) + "/b", apply: false }))?.block, true, "an over-long destination fails closed")
// a bare destination is joined to the source's directory: `new_name` of `..` climbs out of a denied one
assert.equal((await call({ action: "rename_file", file: "secrets/a.ts", new_name: "..", apply: false }))?.block, true)

// a directory moves its whole content
{
  mkdirSync(join(cwd, "pkg/inner"), { recursive: true })
  writeFileSync(join(cwd, "pkg/ok.ts"), "")
  assert.equal(await call({ action: "rename_file", file: "pkg", new_name: "pkg2", apply: false }), undefined, "a clean directory")
  writeFileSync(join(cwd, "pkg/.env"), "")
  assert.equal((await call({ action: "rename_file", file: "pkg", new_name: "pkg2", apply: false }))?.block, true, "a directory that holds .env")
  mkdirSync(join(cwd, "d2/inner"), { recursive: true })
  writeFileSync(join(cwd, "d2/inner/id.pem"), "")
  assert.equal((await call({ action: "rename_file", file: "d2", new_name: "d3", apply: false }))?.block, true, "a denied file one level down")
  mkdirSync(join(cwd, "d4/a/b/c"), { recursive: true })
  assert.equal(await call({ action: "rename_file", file: "d4", new_name: "d5", apply: false }), undefined)
  writeFileSync(join(cwd, "d4/a/b/c/.env"), "")
  assert.equal((await call({ action: "rename_file", file: "d4", new_name: "d5", apply: false }))?.block, true, "a denied file at depth 4")
  // the walk is capped like upstream's enumerateRenamePairs (1000 entries) and fails closed past it
  mkdirSync(join(cwd, "big"))
  for (let i = 0; i < 1001; i++) writeFileSync(join(cwd, "big", `f${i}.ts`), "")
  const big = await call({ action: "rename_file", file: "big", new_name: "big2", apply: false })
  assert.equal(big?.block, true, "past the cap")
  assert.match(big.reason, /too many or too long paths/)
}

// rename: its edits land in files only the server knows; only the preview is let through
for (const apply of [undefined, true, null, "false", 0]) {
  const r = await call({ action: "rename", file: "a.ts", line: 1, symbol: "x", new_name: "y", ...(apply === undefined ? {} : { apply }) })
  assert.equal(r?.block, true, `rename apply=${String(apply)}`)
  assert.match(r.reason, /lsp rename/)
}
assert.equal(await call({ action: "rename", file: "a.ts", line: 1, symbol: "x", new_name: "y", apply: false }), undefined, "the preview")
assert.equal((await call({ action: "rename", file: ".env", new_name: "y", apply: false }))?.block, true, "the preview of a denied file")
assert.equal((await call({ action: "RENAME", file: "a.ts", new_name: "y" }))?.block, true)

// code_actions: listing passes, applying (a workspace edit or a server command) does not
assert.equal(await call({ action: "code_actions", file: "a.ts", line: 1 }), undefined)
assert.equal(await call({ action: "code_actions", file: "a.ts", line: 1, apply: false }), undefined)
assert.equal(await call({ action: "code_actions", file: "a.ts", query: "quickfix" }), undefined, "a kind query lists")
for (const apply of [true, "true", null, 1]) {
  const r = await call({ action: "code_actions", file: "a.ts", apply, query: "x" })
  assert.equal(r?.block, true, `code_actions apply=${String(apply)}`)
  assert.match(r.reason, /lsp code_actions/)
}

// request: an arbitrary method and payload, with its own uris, never judged; denied with or without a file
for (const input of [{ query: "workspace/executeCommand", payload: "{}" }, { query: "x/y", file: "a.ts" }, { query: "textDocument/rename", file: "a.ts", payload: '{"textDocument":{"uri":"file:///x/.env"}}' }]) {
  const r = await call({ action: "request", ...input })
  assert.equal(r?.block, true, JSON.stringify(input))
  assert.match(r.reason, /lsp request/)
}

// ---- tool_result: what the result lists or carries ---------------------------------------------------------------

const notice = /opencode\/opencode\.json denies; result withheld/
{
  const out = await result("Found 2 reference(s):\n  src/a.ts:3:5\n    foo()\n  src/b.ts:9:1\n⚠ 1 location(s) do not mention x (src/c.ts:1:2, …)\nsrc/d.ts(1,2): error TS1: e.g. fine")
  assert.equal(out, undefined, "a clean result is left as it is")
  assert.equal(await fire("tool_result", { toolName: "hover", toolCallId: "c", input: {}, content: [{ type: "text", text: "secrets/k.ts:1:1" }], details: {} }, ctx), undefined, "not an lsp result")
}
// a bare token (no separator, no file://, no ~) is judged only when it exists in cwd
writeFileSync(join(cwd, ".env"), "")
writeFileSync(join(cwd, "credentials.json"), "")
for (const code of ["const k = process.env.API_KEY", "const v = import.meta.env.VITE_X", "const e = Bun.env.X", "return opts.env", "x = a.env.b, c.env"]) {
  assert.equal(await result(`Found 1 reference(s):\n  src/a.ts:3:5\n    ${code}`), undefined, code)
}
assert.equal((await result("Found 1 reference(s):\n  src/secrets.ts:3\n  secrets/k.ts:3:1"))?.isError, true, "a separator is always judged")
assert.equal((await result("Found 1 reference(s):\n  .env:3:1"))?.isError, true, "a bare file that exists")
assert.equal((await result("see file:///x/.ssh/id and ~/.ssh/id and a\\.ssh\\id"))?.isError, true, "file://, ~ and a backslash")
{
  symlinkSync("nowhere", join(cwd, "dangling.pem"))
  assert.equal((await result("  dangling.pem:1:1"))?.isError, true, "a broken link counts as existing")
}
const leaks: Record<string, string> = {
  definition: "Found 1 definition(s):\n  secrets/k.ts:3:5\n    const KEY = 'x'",
  "plain reference": "Found 3 reference(s):\n  src/a.ts:1:1\n  ... 1 additional reference(s) shown without context\n  credentials.json:2:2",
  "absolute location": `Found 1 definition(s):\n  ${homedir()}/.ssh/config:3:5`,
  "path with a space": "Found 1 definition(s):\n  secrets/my file.ts:3:5",
  "workspace symbol": "Found 1 symbol(s) matching \"k\":\n  ⬢ KEY (Config) @ secrets/k.ts:3:5",
  "diagnostic line": "1 error:\n.env:1:1 [error] x",
  "workspace diagnostics": "Workspace diagnostics (TypeScript):\nsrc/a.ts:1:1 [error] x\nsecrets/k.ts:4:2 [error] y",
  "edit summary": "Applied rename:\n  Applied 2 edit(s) to credentials.json",
  "rename_file summary": "Renamed a.ts → b.ts\n  ts: applied 1 edit(s) to secrets/x.ts\n  Renamed a.ts → b.ts",
  created: "Applied \"fix\":\n  Workspace edit:\n    Created .env",
  "rename preview": "Rename preview:\n  ts:\n    secrets/x.ts: 2 edits",
  "preview rename op": "Rename preview:\n  RENAME: a.ts → .env",
  "preview delete op": "Rename preview:\n  DELETE: .env",
  "preview create op": "Rename preview:\n  CREATE: .ssh/authorized_keys",
  "multi-target diagnostics": "✗ secrets/k.ts: 2 errors\n✓ src/a.ts: no issues",
  "missing occurrences note": "No references found\n⚠ 2 textual occurrence(s) of \"KEY\" were not returned (index incomplete): a.ts:3, secrets/k.ts:5",
  "off target note": "Found 3 reference(s):\n  a.ts:1:1\n⚠ 3 location(s) do not mention X (a.ts:1:2, credentials.json:3:4, …)",
  "tsc workspace diagnostics": "Workspace diagnostics (TypeScript):\nsrc/a.ts(1,2): error TS2322: x\nsecrets/k.ts(3,14): error TS2322: y",
  "tsc line, file only": "credentials.json(3,14): error TS1005: z",
  "deadline note": "⚠ Deadline reached; unverified: a.ts, secrets/k.ts",
  "bracketed": "see [.ssh/config] or (secrets/k.ts)",
  "dest of a rename": "Renamed 1 file under pkg → .env",
}
for (const [name, text] of Object.entries(leaks)) {
  const r = await result(text)
  assert.equal(r?.isError, true, name)
  assert.match(r.content[0].text, notice, name)
  assert.doesNotMatch(r.content[0].text, /k\.ts|my file|authorized|\.ssh\/config/, `${name}: the notice names the glob, not the file`)
  assert.equal(r.content.length, 1, name)
}
// details are cut to numbers and booleans, as the other post-checks do
{
  const r = await result("  secrets/k.ts:1:1", { action: "definition", success: true, count: 2, request: { file: "secrets/k.ts" }, serverName: "ts" })
  assert.deepEqual(r.details, { success: true, count: 2 })
}
// a result of an unexpected shape passes, never throws
for (const content of [undefined, [], [{ type: "image" }], "str"]) {
  assert.equal(await fire("tool_result", { toolName: "lsp", toolCallId: "c", input: {}, content, details: {} }, ctx), undefined)
}
// the byte budget holds: a long result is checked in linear work and fails closed past the budget
{
  const many = Array.from({ length: 200 }, (_, i) => `  src/f${i}.ts:1:1`).join("\n")
  assert.equal(await result(many), undefined, "an ordinary long result")
  const huge = Array.from({ length: 20000 }, (_, i) => `  src/f${i}.ts:1:1`).join("\n")
  const t0 = Date.now() // wall-clock bounds are generous (omp's handler budget): a quadratic scan misses them by orders of magnitude
  assert.equal(await result(huge), undefined, "a path of its own is free, as in the search post-check")
  // a text that is made into thousands of parts is what the budget is for
  const r = await result(Array.from({ length: 400 }, (_, i) => `d/w${i}.ts` + ":q".repeat(30)).join(" "))
  assert.equal(r?.isError, true)
  assert.match(r.content[0].text, /has too many or too long paths to check/)
  assert.ok(Date.now() - t0 < 30000, "bounded work")
  assert.equal(await result(Array.from({ length: 3000 }, (_, i) => `w${i}.env.x`).join(" ")), undefined, "denied-looking words under the check cap")
  assert.equal(await result(Array.from({ length: 20000 }, (_, i) => `w${i}.x`).join(" ")), undefined, "words that match no deny glob cost nothing")
  const words = await result(Array.from({ length: 5000 }, (_, i) => `w${i}.env.x`).join(" "))
  assert.equal(words?.isError, true, "past the check cap it fails closed")
  assert.match(words.content[0].text, /has too many or too long paths to check/)
  const wide = await result("  " + "a".repeat(100000) + ".ts:1:1")
  assert.equal(wide?.isError, true, "a path over PATH_MAX fails closed")
  const t1 = Date.now()
  await result(": ".repeat(200000))
  await result("x:1".repeat(100000))
  await result("(".repeat(100000) + "a")
  await result(")".repeat(100000) + "a.ts" + ")".repeat(100000))
  assert.ok(Date.now() - t1 < 30000, "no quadratic scan")
}

// ---- hardening: allowlist, drift, refusal log, existence-check cap, symlink source -------------------------------

const driftLines = () => calls.warn.filter((l) => l.includes("unexpected omp shape"))
const refusalLog = () => {
  const f = join(process.env.XDG_STATE_HOME!, "ecomono", "ecomono.log")
  return existsSync(f) ? readFileSync(f, "utf8").split("\n").filter((l) => l.includes("lsp refused")) : []
}
{
  // an action upstream does not have (a new op, a rename) or a non-string one is refused, with drift
  for (const action of ["frobnicate", "", 5, null, undefined, ["hover"]]) {
    const r = await call({ action, file: "src/a.ts" })
    assert.equal(r?.block, true, `unknown action ${JSON.stringify(action)}`)
    assert.match(r.reason, /lsp/)
  }
  assert.ok(driftLines().some((l) => l.includes("lsp action")), "an unknown action is drift")
  // a file-taking action with no string file passes (omp reports it) but says so
  assert.equal(await call({ action: "definition", line: 1 }), undefined)
  assert.ok(driftLines().some((l) => l.includes("lsp file")), "no string file on a file-taking action is drift")
  // a result that is not an error and has no text part
  assert.equal(await fire("tool_result", { toolName: "lsp", toolCallId: "c", input: {}, content: [{ type: "image" }], details: {} }, ctx), undefined)
  assert.ok(driftLines().some((l) => l.includes("lsp tool_result")), "no text part in a non-error lsp result is drift")
  // every upstream action (lsp/types.ts:11-12) is known: none is refused as unknown
  for (const action of ["diagnostics", "definition", "references", "symbols", "type_definition", "implementation", "code_actions", "status", "reload", "capabilities"]) {
    assert.equal(await call({ action, file: "src/a.ts" }), undefined, `${action} is on the allowlist`)
  }
}
{
  // each refusal is state-logged with its action and reason
  const n = refusalLog().length
  await call({ action: "hover", file: "src/a.ts" })
  await call({ action: "request", query: "x" })
  await call({ action: "definition", file: ".env" })
  await call({ action: "frobnicate" })
  const added = refusalLog().slice(n)
  assert.equal(added.length, 4, "one line per refusal")
  for (const [i, a] of ["hover", "request", "definition", "frobnicate"].entries()) assert.match(added[i], new RegExp(`lsp refused: "?${a}\\b`))
}
{
  // an unknown action is model-issued: it is logged JSON-quoted and cut, so it can neither forge a log line nor flood it
  const f = join(process.env.XDG_STATE_HOME!, "ecomono", "ecomono.log")
  const lines = () => (existsSync(f) ? readFileSync(f, "utf8").split("\n").filter(Boolean) : [])
  const n = lines().length
  const r = await call({ action: "x\n2026-01-01T00:00:00.000Z lsp refused: forged" + "y".repeat(10000) })
  assert.equal(r?.block, true)
  const added = lines().slice(n)
  assert.equal(added.length, 1, "one line per refusal, none forged")
  assert.ok(added[0].length < 300, `bounded log line, got ${added[0].length} chars`)
  assert.ok(!r.reason.includes("\n") && r.reason.length < 300, "bounded single-line reason")
  // a denied path is model-issued too (a glob `**` matches newlines): same quoting and cut
  const m = lines().length
  const d = await call({ action: "definition", file: "a\n2026-01-01T00:00:00.000Z lsp refused: forged\n/.env" + "y".repeat(200) + "/.env" })
  assert.equal(d?.block, true)
  const addedPath = lines().slice(m)
  assert.equal(addedPath.length, 1, "one line per denied path, none forged")
  assert.ok(addedPath[0].length < 300, `bounded log line, got ${addedPath[0].length} chars`)
}
{
  // a realistic 2000-location references result: code context lines full of dotted code words are not withheld
  const loc = (i: number) => `  src/f${i}.ts:${i}:5\n    this.state${i}.currentValueOf a${i}.b.someLongName x${i}.yetAnotherName`
  const text = "Found 2000 reference(s):\n" + Array.from({ length: 2000 }, (_, i) => loc(i)).join("\n")
  assert.equal(await result(text), undefined, "code words with no extension-like tail are not checked")
  assert.equal((await result(text + "\n  .env\n"))?.isError, true, "a bare .env that exists is still withheld")
  // (credentials.json is denied by name, as .env is; a bare secrets.ts matches no glob)
  assert.equal((await result(text + "\n  credentials.json:1:1\n"))?.isError, true, "a bare credentials.json that exists is still withheld")
}
{
  // a bare token is looked up only when a deny glob matches its name; the shape of its extension does not matter
  for (const name of ["agent.db-wal", "agent.db-shm", "agent.db-journal", "foo.env.production-local", "foo.env.productionlocal"]) {
    writeFileSync(join(cwd, name), "")
    assert.equal((await result(`Found 1 reference(s):\n  ${name}:1:1`))?.isError, true, `${name} exists and is denied`)
  }
  assert.equal(await result("Found 1 reference(s):\n  agent.db-nothere:1:1"), undefined, "a denied name that does not exist is a code word")
  for (const code of ["const k = process.env.X", "x = this.env.production-local", "return opts.env"]) {
    assert.equal(await result(`Found 1 reference(s):\n  src/a.ts:3:5\n    ${code}`), undefined, code)
  }
}
{
  // a bare token that is a symlink in cwd is judged by where it points, as deny() does with realish
  symlinkSync(".env", join(cwd, "alias.ts"))
  // (a link with no `.` or `/` in its name, `alias`, is no candidate at all: lspPaths ceiling, as at baseline)
  writeFileSync(join(cwd, "fine.txt"), "")
  symlinkSync("fine.txt", join(cwd, "okalias.ts"))
  assert.equal((await result("Found 1 reference(s):\n  alias.ts:1:1"))?.isError, true, "alias.ts -> .env")
  assert.equal(await result("Found 1 reference(s):\n  okalias.ts:1:1"), undefined, "a link to an allowed file")
}
{
  // rename_file moves the final entry, never its target (omp lsp/tool.ts: lstat of the source, isDirectory of that, so a
  // link to a directory is one pair): the preview does not walk the link's target
  mkdirSync(join(cwd, "linktarget"), { recursive: true })
  writeFileSync(join(cwd, "linktarget/.env"), "")
  symlinkSync("linktarget", join(cwd, "lnk"))
  assert.equal(await call({ action: "rename_file", file: "lnk", new_name: "lnk2", apply: false }), undefined, "a symlink source moves only the link")
}

console.log("test_lsp: all assertions passed")
