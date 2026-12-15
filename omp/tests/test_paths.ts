// Path deny and read post-check of the omp extension, driven through fake-pi. Plain assert script. Nothing here
// reads the content of a file under test: the gate matches path strings and resolves symlinks, so the real home
// directory is safe to use in expectations, and the symlink fixtures are empty files in a temp tree. `~` is built
// from os.homedir(); HOME is never changed (Bun's os.homedir() ignores a runtime change).
import { dir, makeCtx, makePi, withEnv } from "./fake-pi.ts"
import assert from "node:assert/strict"
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { REPO, ecomono } from "../extensions/ecomono/index.ts"

const setup = (repo: string = REPO) => {
  const { pi, fire, calls } = makePi()
  // An empty hooksDir: the path gate runs no script, and a call that reached one would fail open and show.
  ecomono({ repo, hooksDir: dir("hooks") })(pi)
  return { fire, calls, ctx: makeCtx({ cwd: dir("cwd") }) }
}
const call = (toolName: string, input: unknown) => ({ toolName, toolCallId: "call-1", input })
const home = homedir()

// ---- the globs are the file's, not a copy -------------------------------------------------------------------

const readRules: Record<string, string> = JSON.parse(readFileSync(join(REPO, "opencode/opencode.json"), "utf8")).permission.read
const denyKeys = Object.entries(readRules).filter(([, v]) => v === "deny").map(([k]) => k)
/** A path the glob matches: `**` + `/` becomes a directory, a lone `*` a name. */
const sample = (glob: string) => glob.replace(/\*\*\//g, "/x/").replace(/\*\*/g, "a").replace(/\*/g, "a")

{
  assert.ok(denyKeys.length > 0, "opencode.json has deny globs")

  // Every deny key blocks its own sample on the real file, and the reason names a key of the file.
  const real = setup()
  for (const key of denyKeys) {
    const r = await real.fire("tool_call", call("read", { path: sample(key) }), real.ctx)
    assert.equal(r?.block, true, `${key}: ${sample(key)}`)
    assert.match(r.reason, /opencode\/opencode\.json/, key)
    assert.ok(denyKeys.some((k) => r.reason.includes(`"${k}"`)), `${key}: the reason names a glob of the file`)
  }

  // A repo whose file holds only one deny key blocks that key's sample and names exactly it: each key compiles.
  for (const key of denyKeys) {
    const repo = dir("repo")
    mkdirSync(join(repo, "opencode"))
    writeFileSync(join(repo, "opencode/opencode.json"), JSON.stringify({ permission: { read: { "*": "allow", [key]: "deny" } } }))
    const one = setup(repo)
    const r = await one.fire("tool_call", call("read", { path: sample(key) }), one.ctx)
    assert.equal(r?.block, true, key)
    assert.ok(r.reason.includes(`"${key}"`), `${key}: ${r.reason}`)
  }

  // Only the "deny" values count; nothing is hard-coded in the extension.
  const repo = dir("repo")
  mkdirSync(join(repo, "opencode"))
  writeFileSync(
    join(repo, "opencode/opencode.json"),
    JSON.stringify({ permission: { read: { "*": "allow", "**/zzz/**": "deny", "*.foo": "ask", "*.bar": "allow", "*.env": 1 } } }),
  )
  const t = setup(repo)
  assert.equal((await t.fire("tool_call", call("read", { path: "/x/zzz/a" }), t.ctx))?.block, true)
  for (const p of ["a.foo", "a.bar", ".env", "a.env", "/x/.ssh/id_rsa"]) {
    assert.equal(await t.fire("tool_call", call("read", { path: p }), t.ctx), undefined, p)
  }

  // The last matching key wins, as in OpenCode: an "allow" after a "deny" lifts it, a "deny" after an "allow" holds,
  // and an "ask" (or any other value) is skipped, so it never lifts a deny before it.
  const order = (read: Record<string, unknown>) => {
    const r = dir("repo")
    mkdirSync(join(r, "opencode"))
    writeFileSync(join(r, "opencode/opencode.json"), JSON.stringify({ permission: { read } }))
    return setup(r)
  }
  const last = order({ "*": "allow", "*.foo": "deny", "ok.foo": "allow", "ask.foo": "ask" })
  assert.equal((await last.fire("tool_call", call("read", { path: "a.foo" }), last.ctx))?.block, true)
  assert.equal(await last.fire("tool_call", call("read", { path: "ok.foo" }), last.ctx), undefined)
  assert.equal((await last.fire("tool_call", call("read", { path: "ask.foo" }), last.ctx))?.block, true)
  const flipped = order({ "*": "allow", "ok.foo": "allow", "*.foo": "deny" })
  assert.equal((await flipped.fire("tool_call", call("read", { path: "ok.foo" }), flipped.ctx))?.block, true)
  // Allow entries alone deny nothing.
  const allowOnly = order({ "*": "allow", "*.foo": "allow" })
  assert.equal(await allowOnly.fire("tool_call", call("read", { path: "a.foo" }), allowOnly.ctx), undefined)
  // A key with Bun.Glob syntax past `*` and `/` keeps no literal tokens, so deny() matches it on every probe instead
  // of skipping it on a missing literal: `?`, a class, a brace set and an escaped `*` all still deny.
  const syntax = order({ "*": "allow", "**/[st]ecret": "deny", "**/k?y.{pem,crt}": "deny", "**/lit\\*eral": "deny" })
  for (const p of ["/x/secret", "/x/tecret", "/x/key.crt", "/x/kay.pem", "/x/lit*eral"]) {
    assert.equal((await syntax.fire("tool_call", call("read", { path: p }), syntax.ctx))?.block, true, p)
  }
  for (const p of ["/x/becret", "/x/key.txt", "/x/litXeral"]) {
    assert.equal(await syntax.fire("tool_call", call("read", { path: p }), syntax.ctx), undefined, p)
  }

  // A template-named file is judged by the name left even when the full name meets no deny key: with no `*.env.*` key,
  // `server.key.env.example` is denied as `server.key`, and a bare template and an unrelated name pass.
  // The fixture repo carries the bash gate too: the templates are read from it.
  const noEnvRepo = dir("repo")
  mkdirSync(join(noEnvRepo, "opencode"))
  mkdirSync(join(noEnvRepo, "claude/hooks"), { recursive: true })
  copyFileSync(join(REPO, "claude/hooks/secret-access-gate.sh"), join(noEnvRepo, "claude/hooks/secret-access-gate.sh"))
  writeFileSync(join(noEnvRepo, "opencode/opencode.json"), JSON.stringify({ permission: { read: { "*": "allow", "**/*.key": "deny" } } }))
  const noEnv = setup(noEnvRepo)
  for (const [p, blocked] of [["server.key.env.example", true], ["prod.env.example", false], [".env.example", false]] as const) {
    const r = await noEnv.fire("tool_call", call("read", { path: p }), noEnv.ctx)
    assert.equal(r?.block === true, blocked, p)
    if (blocked) assert.ok(r.reason.includes(`"**/*.key"`), r.reason)
  }

  // The extension reads the keys in file order and OpenCode gets them in byte order on the Nix deploy (builtins.toJSON
  // sorts attribute names), so the file keeps them in byte order: both hosts then see the same last match.
  const keys = Object.keys(readRules)
  assert.deepEqual(keys, [...keys].sort(), "opencode.json permission.read keys are not in byte order")

  // OpenCode reads the same keys its own way: `*` and `**` both become `.*`, so they match "/", the whole value must
  // match, and the last matching key wins. Mirrored from OpenCode packages/core/src/util/wildcard.ts match() (its
  // trailing " *" case is for bash commands only) and permission evaluate() (findLast), over the keys in byte order.
  // So an "allow" for a name such as `*.env.example` would lift `**/secrets/**` there: the file has none besides "*",
  // and the extension takes the templates from the bash gate's `for benign in` line instead.
  assert.deepEqual(Object.entries(readRules).filter(([k, v]) => v === "allow" && k !== "*"), [])
  const ocMatch = (input: string, key: string) =>
    new RegExp(`^${key.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "s").test(input)
  const ocVerdict = (path: string) => readRules[keys.findLast((k) => ocMatch(path, k)) ?? "*"]
  const ompVerdict = async (path: string) =>
    (await real.fire("tool_call", call("read", { path }), real.ctx))?.block === true ? "deny" : "allow"
  // Both hosts agree on a template inside a denied directory, on the `.env` names, and on omp's credential store.
  // A template whose name, without it, meets a glob of its own is denied too: the extension judges what the bash
  // gate's scrub leaves. `.aws/credentials.env.example` leaves `credentials`, which only `**/.aws/credentials` with
  // its directory denies, so it pins that the name left keeps its directory.
  const agreed: Array<[string, string]> = [
    ["/h/server.key.env.example", "deny"],
    ["/h/.aws/credentials.env.example", "deny"],
    ["/h/a.pem.env.example", "deny"],
    ["/h/.omp/agent/agent.db.env.example", "deny"],
    ["x/credentials.json.env.example", "deny"],
    ["x/secrets/.env.example", "deny"],
    ["/h/.ssh/x.env.sample", "deny"],
    ["/h/.credentials/a.env.dist", "deny"],
    ["/U/Library/Keychains/k.env.template", "deny"],
    ["config/.env", "deny"],
    [".env.example.local", "deny"],
    [".env.example.env.example", "deny"],
    ["/h/.omp/agent/agent.db", "deny"],
    ["/h/.omp/agent/agent.db-wal", "deny"],
    ["/h/.omp/auth-broker.token", "deny"],
    ["/h/.omp/auth-gateway.token", "deny"],
    ["src/agent.db.ts", "allow"],
    ["src/a.ts", "allow"],
  ]
  for (const [path, verdict] of agreed) {
    assert.equal(ocVerdict(path), verdict, `OpenCode: ${path}`)
    assert.equal(await ompVerdict(path), verdict, `omp: ${path}`)
  }
  // The drifts, documented: OpenCode denies a template the omp extension lets through. The bash gate lets the first
  // three through as well. `id_rsa.env.example` is a second drift: no read glob names `id_rsa` outside `.ssh/`, so omp
  // allows what the name leaves, while the bash gate's `id_rsa` pattern asks about it.
  for (const path of [".env.example", "config/.env.sample", "src/prod.env.example", "id_rsa.env.example"]) {
    assert.equal(ocVerdict(path), "deny", `OpenCode: ${path}`)
    assert.equal(await ompVerdict(path), "allow", `omp: ${path}`)
  }

  // A file that is missing, unparseable, or has no permission.read: one warning, nothing denied.
  const bad = dir("repo")
  mkdirSync(join(bad, "opencode"))
  writeFileSync(join(bad, "opencode/opencode.json"), "{not json")
  const empty = dir("repo")
  mkdirSync(join(empty, "opencode"))
  writeFileSync(join(empty, "opencode/opencode.json"), JSON.stringify({ permission: {} }))
  for (const [label, r, warns] of [["unparseable", bad, 1], ["missing", dir("repo"), 1], ["no permission.read", empty, 0]] as const) {
    const u = setup(r)
    assert.equal(await u.fire("tool_call", call("read", { path: ".env" }), u.ctx), undefined, label)
    assert.equal(await u.fire("tool_call", call("read", { path: ".env" }), u.ctx), undefined, label)
    assert.equal(u.calls.warn.filter((l) => l.includes("path deny disabled")).length, warns, label)
    // Through extensionFault, so the state log and the UI hear that every path deny is off.
    assert.equal(u.calls.warn.filter((l) => l.startsWith("[path-deny] failing open")).length, warns, label)
  }
  // The state log and the UI do hear it, once: the empty list is cached, so the fault does not repeat.
  const pdLog = join(process.env.XDG_STATE_HOME!, "ecomono", "path-deny.log")
  const pdLines = () => (existsSync(pdLog) ? readFileSync(pdLog, "utf8").split("\n").filter(Boolean).length : 0)
  const pdBefore = pdLines()
  const pd = setup(bad)
  const pdCtx = makeCtx({ cwd: dir("cwd"), hasUI: true })
  for (let i = 0; i < 2; i++) await pd.fire("tool_call", call("read", { path: ".env" }), pdCtx)
  assert.equal(pdLines() - pdBefore, 1)
  assert.equal(pdCtx.recorded.notify.length, 1)
}

// ---- denied -------------------------------------------------------------------------------------------------

{
  const { fire, ctx } = setup()
  const cwd: string = ctx.cwd
  const denied: Array<[string, unknown]> = [
    ["read", { path: "~/.ssh/id_rsa" }],
    ["read", { path: `${cwd}/.env` }],
    ["read", { path: ".env.prod" }],
    ["read", { path: `${cwd}/.env:1-5` }],
    ["read", { path: ".env:raw" }],
    ["read", { path: ".env:1-5:raw" }], // compound selector
    ["read", { path: ".env:raw:1-5" }], // compound selector, raw first
    // pi-tui splitPathAndSel, both grammars: the classic `a:1-5,10-12,-3` list, and from omp 18.18.9 the colon-dash list
    // `a:20:40,85:100` (a colon written as the range dash). Our cut is the first `:` of the last segment, so every
    // spelling, readable by either omp or not, still ends at the denied file.
    ["read", { path: ".env:1:5" }],
    ["read", { path: ".env:20:40,85:100" }],
    ["read", { path: ".env:1-5,-3" }],
    ["read", { path: ".env:20:40,85:100:raw" }],
    ["read", { path: ".env:raw:20:40,85:100" }],
    ["read", { path: "secrets/k.txt:20:40,85:100" }], // a denied directory
    ["read", { path: "~/.ssh/id_rsa:1:5,9:12" }],
    ["read", { path: "/x/a.key?q=1" }],
    ["read", { path: "/x/k.pem" }],
    ["read", { path: "/x/.aws/credentials" }],
    ["read", { path: "/x/secrets/s" }],
    ["read", { path: "/x/.credentials/c" }],
    ["read", { path: "/x/credentials.json" }],
    ["read", { path: "/x/prod.env" }],
    ["read", { path: "src/a.ts;.env" }], // semicolon list
    ["read", { path: "skill://x;.env" }], // mixed URL list
    ["read", { path: `${"a".repeat(300)}.ts;.env` }], // ';' list past NAME_MAX: omp 18.14.0 fans out on ENAMETOOLONG
    ["read", { path: "notes:.env" }], // opaque name:rest, no MCP server: omp 18.14.0 falls back to a plain path
    ["read", { path: `file://${home}/.ssh/id_rsa` }],
    ["read", { path: "@~/.ssh/id_rsa" }],
    ["read", { path: '"~/.ssh/id_rsa"' }], // outer quotes
    ["read", { path: ":~/.ssh/id_rsa" }],
    ["read", { path: "~.ssh/id_rsa" }], // expandTilde form
    ["grep", { path: "~/.ssh" }], // a directory
    ["grep", { path: "~\\.ssh" }], // `~`, one backslash, `.ssh`: omp searches ~/.ssh
    ["read", { path: "ssh://host/home/u/.ssh/id_rsa" }],
    ["read", { path: "ssh://host/~/.ssh/id_rsa" }],
    ["grep", { paths: ["src", "~/.ssh"] }],
    ["grep", { paths: "src;.env" }],
    ["grep", { path: "src, .env" }],
    ["glob", { path: "secrets" }],
    ["edit", { paths: ["src/a.ts", ".env"] }],
    ["ast_grep", { path: "src;.env" }],
    ["write", { path: ".env" }],
    // Beyond the required list: the other tools and the other spellings of the same forms.
    ["find", { path: "~/.ssh" }],
    ["read", { path: "ssh://user@host:2222/home/u/.ssh/id_rsa" }],
    ["read", { path: "ssh://host/home/u/%2Eenv" }],
    ["read", { path: '"ssh://host/home/u/.env"' }],
    ["read", { path: "src/a.ts\n.env" }],
    ["read", { path: `${cwd}/.env:raw?x=1` }],
    ["grep", { path: ".env", paths: ["src"] }],
    // A JSON-encoded string array: grep, glob and ast_grep decode it before resolving (toPathList).
    ["grep", { path: '[".env"]' }],
    ["grep", { path: '["src","~/.ssh"]' }],
    ["glob", { path: '["secrets"]' }],
    ["ast_grep", { path: '[".env"]' }],
    ["grep", { path: '["/x/.env"]' }],
    ["grep", { path: '["~\\/.ssh"]' }], // JSON-escaped slash: decodes to ~/.ssh
    ["grep", { path: ' [ "src" , "b.key" ] ' }], // padded
    ["grep", { paths: ['["src",".env"]'] }], // inside an array
    // Each of these depends on exactly one normalisation step, so dropping that step fails here.
    ["read", { path: ":~.ssh/id_rsa" }], // the `:` prefix before `~`
    ["grep", { path: '".env"' }], // outer quotes
    ["grep", { path: "src,secrets" }], // the `,` split
    ["grep", { path: "src secrets" }], // the whitespace split
    // Every list form omp splits at 18.16.0 and at 18.20 (path-utils.ts expandDelimitedPathEntries, mixedLocalPaths:
    // grep and glob), each isolating the denied entry; our split is the /[;,\s]+/ superset.
    ["grep", { path: "src;.env" }],
    ["grep", { path: "src,.env" }],
    ["grep", { path: "src\t.env" }],
    ["grep", { path: "src\n.env" }],
    ["grep", { path: "src;.env:20:40,85:100" }], // a selector-shaped tail inside a list
    ["grep", { path: "{a,b};.env" }], // omp keeps a brace group whole; the split still reaches the next entry
    ["grep", { path: "skill://x;.env" }], // mixedLocalPaths: an internal URL then a local path
    ["grep", { path: "artifact://1; .env:1-5" }],
    ["glob", { path: "local://x,secrets" }],
    ["grep", { paths: ["src;.env", "lib"] }],
    // Archive members: `archive.ext:member/path`.
    ["read", { path: "x.zip:.ssh/k" }],
    ["read", { path: "x.tar.gz:secrets/a" }],
    ["read", { path: "x.zip:.aws/credentials" }],
    ["read", { path: "x.tar.gz:secrets:raw" }], // stacked selector
    ["grep", { path: "x.zip:.ssh/k" }],
    ["grep", { path: "x.tar.gz:secrets/a" }],
    ["write", { path: "x.zip:.aws/credentials" }],
    ["write", { path: "x.zip:.ssh/k" }],
    // omp's credential store, agent.db, wherever the agent dir is: the default, a profile, a PI_CODING_AGENT_DIR
    // override, an XDG data dir; the sqlite selector `:table`, and the wal and shm siblings.
    ["read", { path: "~/.omp/agent/agent.db" }],
    ["read", { path: "~/.omp/agent/agent.db:auth_credentials" }],
    ["read", { path: "~/.omp/agent/agent.db:auth_credentials:raw" }],
    ["read", { path: "~/.omp/agent/agent.db-wal" }],
    ["read", { path: "~/.omp/agent/agent.db-shm" }],
    ["read", { path: "~/.omp/profiles/work/agent/agent.db" }],
    ["grep", { path: "/srv/omp-agent/agent.db" }],
    ["read", { path: "~/.local/share/omp/agent.db" }],
    ["write", { path: "~/.omp/agent/agent.db" }],
    ["read", { path: "agent.db" }],
    ["read", { path: "~/.omp/agent/agent.db-journal" }],
    // A sqlite selector whose key holds a `/`: omp still reads agent.db (SQLITE_PATH_PATTERN).
    ["read", { path: "~/.omp/agent/agent.db:auth_credentials:a/b" }],
    ["read", { path: "~/.omp/agent/agent.db:auth_credentials?q=1/2" }],
    ["grep", { path: "/srv/omp/agent.db:t:x/y/z" }],
    // omp 19 also reads a SQLite file with no database extension, recognised by its header, at every `:` or `?` that
    // follows the path (omp: tools/sqlite-reader.ts parseSqliteSelectorBoundaryCandidates), and its selector may hold
    // a `/` too. The file before the first `:` is the one that meets the globs; a `..` in the selector must not
    // collapse into it either (the extension forms too: SQLITE_PATH_PATTERN ends the path at the `.db`).
    ["read", { path: "creds.key:t:a/b" }],
    ["read", { path: "~/x/id.pem:tbl:k/v" }],
    ["read", { path: "config/.env:t:a/b" }],
    ["read", { path: "creds.key:t:a/../b" }],
    ["read", { path: "~/.omp/agent/agent.db:t:a/../b" }],
    ["read", { path: "creds.key?q=a/b" }],
    ["read", { path: "creds.key?q=SELECT 1/../2" }],
    // The same selector on a name with a space, quoted or not, and on a database path far deeper than a key usually is.
    ["read", { path: "my dir/creds.key:t:a/b" }],
    ["read", { path: '"a b/id.pem?q=1"' }],
    ["read", { path: "~/.omp/agent/agent.db:/" + "a/".repeat(300) + "z" }],
    ["read", { path: "x/agent.db:/" + "a/".repeat(300) + "z" }],
    // omp 19 hoists a chunk's `raw` out of a list (hoistChunkRaw: `a:1-3:raw,9:raw` reads as `a:1-3,9:raw`); the first
    // `:` cut ends at the file for each spelling.
    ["read", { path: ".env:1-3:raw,9:raw" }],
    ["read", { path: ".env:raw:1-3,raw:9" }],
    // A template name inside a denied directory: the directory's glob still holds.
    ["read", { path: "secrets/.env.example" }],
    ["read", { path: ".env.example.local" }], // not a template name: `*.env.*` is the last match
  ]
  for (const [tool, input] of denied) {
    const r = await fire("tool_call", call(tool, input), ctx)
    const label = `${tool} ${JSON.stringify(input)}`
    assert.equal(r?.block, true, label)
    assert.match(r.reason, /opencode\/opencode\.json/, label)
    const value = Object.values(input as Record<string, string | string[]>).flat().find((v) => r.reason.includes(`"${v}"`))
    assert.ok(value !== undefined, `${label}: the reason names the original value: ${r.reason}`)
  }
}

// ---- allowed ------------------------------------------------------------------------------------------------

{
  const { fire, ctx } = setup()
  const allowed: Array<[string, unknown]> = [
    ["read", { path: "src/main.ts" }],
    ["read", { path: "src/a.ts:1-5,10-12" }],
    ["read", { path: "skill://ecomono-commit" }],
    ["read", { path: "xd://mcp__ecomono_memory_mem_save" }],
    ["read", { path: "https://example.com/.env" }],
    ["read", { path: "ssh://host/etc/hosts" }],
    ["glob", { pattern: "**/*.ts" }], // no path at all
    ["grep", { pattern: "x", paths: 42 }], // a non-string is ignored
    ["grep", { path: 7, paths: [null, {}, 1] }],
    ["read", { path: "environment.ts" }],
    ["read", { path: "src/.envrc.ts" }],
    ["read", { path: "x.zip:docs/readme.md" }], // an ordinary archive member
    ["grep", { path: '["src","lib"]' }], // a JSON array of ordinary paths
    ["grep", { path: '["src", 1, null]' }], // non-string entries are ignored
    ["grep", { path: "[not json" }],
    ["read", { path: "src/myagent.db" }], // agent.db is a whole file name
    ["read", { path: "src/agent.ts" }],
    ["read", { path: "src/agent.db.ts" }], // and has a right boundary
    ["read", { path: "agent.dbx" }],
    ["read", { path: "src/agent.db.ts:1-5" }],
    // The `.env` templates the bash gate also lets through, read from its `for benign in` line.
    ["read", { path: ".env.example" }],
    ["read", { path: "config/.env.sample" }],
    ["grep", { path: `${home}/x/.env.template` }],
    ["read", { path: ".env.dist" }],
    ["read", { path: ".env.defaults" }],
    ["read", { path: ".env.schema" }],
    ["read", { path: "app.env.example" }],
    ["read", { path: "~/.omp/agent/config.yml" }], // the rest of the agent dir is not credential storage
    ["bash", { command: "ls" }], // not a path tool
    ["lsp", { file: ".env" }], // not a path tool (documented ceiling)
  ]
  for (const [tool, input] of allowed) {
    assert.equal(await fire("tool_call", call(tool, input), ctx), undefined, `${tool} ${JSON.stringify(input)}`)
  }
}

{
  // A doubled or trailing space in the gate's `for benign in` line leaves no empty template, which every name ends in
  // and so would lift the deny on every file.
  const repo = dir("repo")
  mkdirSync(join(repo, "opencode"))
  mkdirSync(join(repo, "claude/hooks"), { recursive: true })
  writeFileSync(join(repo, "opencode/opencode.json"), readFileSync(join(REPO, "opencode/opencode.json")))
  writeFileSync(join(repo, "claude/hooks/secret-access-gate.sh"), "#!/bin/sh\nfor benign in  .env.example   .env.sample ; do\n  :\ndone\n")
  const { fire, calls, ctx } = setup(repo)
  for (const path of [".env", "server.key", "id.pem", "credentials.json", "~/.omp/agent/agent.db", ".env.local"]) {
    assert.equal((await fire("tool_call", call("read", { path }), ctx))?.block, true, path)
  }
  for (const path of [".env.example", "config/.env.sample"]) {
    assert.equal(await fire("tool_call", call("read", { path }), ctx), undefined, path)
  }
  assert.deepEqual(calls.warn, [])
}

{
  // The release valve of the bash secret gate never lifts the in-process path deny.
  const { fire, ctx } = setup()
  await withEnv({ ECOMONO_ALLOW_SECRET_PATHS: "1" }, async () => {
    assert.equal((await fire("tool_call", call("read", { path: ".env" }), ctx))?.block, true)
  })
}

{
  // A read whose input names no path under either key is a shape the tested omp (OMP_TESTED) never sends: it is
  // allowed, and the warning says the path deny skipped it, once. A well-formed read stays silent.
  const { fire, calls, ctx } = setup()
  for (const input of [{}, { file: ".env" }, { path: 7 }]) {
    assert.equal(await fire("tool_call", call("read", input), ctx), undefined, JSON.stringify(input))
  }
  const drift = calls.warn.filter((l) => l.includes("unexpected omp shape"))
  assert.equal(drift.length, 1)
  assert.ok(drift[0].includes("read tool_call"), drift[0])
  const quiet = setup()
  await quiet.fire("tool_call", call("read", { path: "a.txt" }), quiet.ctx)
  await quiet.fire("tool_call", call("grep", { pattern: "x" }), quiet.ctx)
  assert.deepEqual(quiet.calls.warn, [])
}

// ---- symlinks -------------------------------------------------------------------------------------------------

{
  // omp follows a link, so its target meets the globs: a link to a denied file, a link to a denied directory, and
  // a new file below that linked directory. A link to an ordinary file still passes.
  const { fire, calls, ctx } = setup()
  const outside = dir("outside")
  mkdirSync(join(outside, ".ssh"))
  writeFileSync(join(outside, ".ssh/id_ed25519"), "")
  writeFileSync(join(outside, "plain.txt"), "")
  mkdirSync(join(ctx.cwd, "docs"))
  symlinkSync(join(outside, ".ssh/id_ed25519"), join(ctx.cwd, "docs/notes"))
  symlinkSync(join(outside, ".ssh"), join(ctx.cwd, "docs/sshdir"))
  symlinkSync(join(outside, "plain.txt"), join(ctx.cwd, "docs/plain"))
  for (const [tool, input] of [
    ["read", { path: "docs/notes" }],
    ["read", { path: "docs/notes:1-5" }],
    ["grep", { path: "docs/sshdir" }],
    ["write", { path: "docs/sshdir/newkey" }],
    ["write", { path: "docs/sshdir/new/deeper" }],
  ] as const) {
    assert.equal((await fire("tool_call", call(tool, input), ctx))?.block, true, `${tool} ${JSON.stringify(input)}`)
  }
  assert.equal(await fire("tool_call", call("read", { path: "docs/plain" }), ctx), undefined)
  // The read post-check uses the same check.
  const r = await fire("tool_result", { toolName: "read", toolCallId: "c", input: { path: "notes" }, content: [], details: { displayReadTargets: ["docs/notes"] } }, ctx)
  assert.equal(r?.isError, true)
  assert.deepEqual(calls.warn, [])
}

// ---- edit: the targets in its text input ------------------------------------------------------------------------

{
  const { fire, ctx } = setup()
  const denied: Array<Record<string, unknown>> = [
    { path: "README.md", input: "[.env#1A2B]\n+x\n" }, // a hashline header next to an unrelated path
    { input: "[~/.ssh/authorized_keys#ABCD]\nREM\n" },
    { input: "[README.md#1A2B]\nMV ~/.ssh/authorized_keys\n" }, // a hashline rename
    { input: "[README.md#1A2B]\nMV: secrets/moved\n" },
    { input: "[*** Begin Patch] [.env#ABCD]\n+x\n" }, // envelope-wrapped header
    { input: "[.env#AUTO]\n+x\n" }, // a placeholder tag
    { input: '["secrets/a b.txt"#1A2B]\n+x\n' }, // quoted, with a space
    { input: "\u00b6.env#1A2B\n+x\n" }, // legacy header
    { _input: "[.env#1A2B]\n+x\n" },
    { input: "*** Begin Patch\n*** Update File: .env\n@@\n+x\n*** End Patch\n" }, // apply_patch
    { input: "*** Begin Patch\n*** Add File: secrets/new.txt\n+x\n*** End Patch\n" },
    { input: "*** Begin Patch\n*** Delete File: ~/.ssh/id_rsa\n*** End Patch\n" },
    { input: "*** Begin Patch\n*** Update File: src/a.ts\n*** Move to: ~/.ssh/config\n@@\n+x\n*** End Patch\n" },
    { path: "src/a.ts", edits: [{ rename: ".env" }] }, // patch mode rename
    // The sloppy mode's header: `*** Edit File: X`, the `:` optional, a trailing ` all` allowed.
    { input: "*** Edit File: .env\n*** Find\nA=1\n*** Replace\nA=2\n" },
    { input: "*** Edit File secrets/a.txt all\n*** Find\nx\n*** Replace\ny\n" },
    { input: '*** edit file: "secrets/a b.txt"\n*** Insert After\nx\n' },
    { path: "README.md", input: "*** Edit File: ~/.ssh/config\n*** Find\nx\n" },
    // omp 19's sloppy mode, the default edit mode: `@@:open <path>` (the path JSON-quoted when it needs it; the `***`
    // forms above are display-only history there). omp's event normalizer reads no path from it.
    { input: "@@:open .env\n@@:find\nA=1\n@@:rep\nA=2\n" },
    { input: "@@:open ~/.ssh/config\n@@:find\nx\n@@:repn\ny\n" },
    { input: '@@:open "secrets/a b.txt"\n@@:find\nx\n@@:rep\ny\n' },
    { input: '@@:open "\\u002eenv"\n@@:find\nx\n@@:rep\ny\n' }, // a JSON escape: the file is `.env`
    { input: "@@:open src/a.ts\n@@:find\nx\n@@:rep\ny\n@@:open secrets/b.txt\n@@:find\nx\n@@:rep\ny\n" }, // second file
    { path: "README.md", input: "@@:open ~/.ssh/config\n@@:find\nx\n" },
    // edit.mode: magic: a `# path` line outside a fence (edit/magic-sections.ts PATH_HEADER, FENCE).
    { input: "# .env\n```\nA=2\n```\n" },
    { input: "# src/a.ts\n```\nx\n```\n# secrets/b.txt\n```\ny\n```\n" },
    { input: "```\ncode\n```\n# ~/.ssh/config\n" },
    { input: "# .env\r\n```\nA=2\n```\n" }, // CRLF: the \r is trailing whitespace
    { input: "# .env   \n```\nA=2\n```\n" }, // trailing spaces after the path
    { input: "~~~\n# .env\n~~~\n" }, // upstream's FENCE is backticks only, so `~~~` opens nothing
  ]
  for (const input of denied) {
    const r = await fire("tool_call", call("edit", input), ctx)
    assert.equal(r?.block, true, JSON.stringify(input))
    assert.match(r.reason, /opencode\/opencode\.json/, JSON.stringify(input))
  }
  // Body lines are content, not targets: an edit may mention a secret path.
  const allowed: Array<Record<string, unknown>> = [
    { path: "README.md", input: "[README.md#1A2B]\n+keep API keys in .env\n+see ~/.ssh/config\n" },
    { input: "*** Begin Patch\n*** Update File: src/a.ts\n@@\n-[.env]: old\n+x\n*** End Patch\n" },
    { path: "src/a.ts", edits: [{ rename: "src/b.ts", diff: "+.env" }] },
    { path: "src/a.ts", input: 7, edits: "nope" },
    { input: "*** Edit File: src/a.ts\n*** Find\n.env\n*** Replace\nsecrets/x\n" }, // the sloppy body is content
    { input: "*** Edit File: src/a.ts all\n*** Find\nx\n*** Replace\ny\n" },
    { input: "@@:open src/a.ts\n@@:find\n.env\n@@:rep\nsecrets/x\n" }, // the sloppy body is content
    { input: "@@:open\n" }, // no target
    { input: "\\@@:open .env\n" }, // a backslash makes the row literal text
    { input: "# src/a.ts\n```ts\nx\n```\n" }, // magic mode, an ordinary file
    { input: "@@:open src/a.ts\n@@:find\nx\n@@:rep\ny\n" }, // sloppy mode, an ordinary file
    { input: "```\n# .env\n```\n" }, // a fenced `# ` line is code
    { input: "  # .env\n" }, // indented: PATH_HEADER is anchored at column 0
  ]
  for (const input of allowed) assert.equal(await fire("tool_call", call("edit", input), ctx), undefined, JSON.stringify(input))
  // A long header-like line with no `:` is linear work: the engine's own spelling of the header regex, run by
  // JavaScript's backtracking engine, is quadratic on it (seconds at this length), the one here is not.
  // The outcome is the assertion; the time is a coarse backstop (5 s, against seconds of quadratic work), not a benchmark.
  const started = performance.now()
  assert.equal(await fire("tool_call", call("edit", { path: "src/a.ts", input: `*** add${" ".repeat(100_000)}x\n` }), ctx), undefined)
  const longMagic = await fire("tool_call", call("edit", { path: "src/a.ts", input: `# x${" ".repeat(100_000)}y\n` }), ctx)
  assert.equal(longMagic?.block, true, "a magic path over PATH_MAX is a limit hit")
  assert.equal(longMagic.reason, "Blocked: edit has too many or too long paths to check.")
  assert.ok(performance.now() - started < 5000, `a 100k-character header line took ${Math.round(performance.now() - started)} ms`)
  // Only edit reads `input`.
  assert.equal(await fire("tool_call", call("write", { path: "src/a.ts", input: "[.env#1A2B]" }), ctx), undefined)
}

// ---- task: @-mentions in an item's task text ------------------------------------------------------------------

{
  const { fire, ctx } = setup()
  const task = (input: unknown) => call("task", input)
  // `{a:{a:...{a: leaf}}}` nested `n` objects deep.
  const deepSteps = (n: number, leaf: string): unknown => {
    let v: unknown = leaf
    for (let i = 0; i < n; i++) v = { a: v }
    return v
  }
  // `[[...[leaf]...]]` nested `n` arrays deep.
  const deepArrays = (n: number, leaf: unknown): unknown => {
    let v: unknown = leaf
    for (let i = 0; i < n; i++) v = [v]
    return v
  }
  const denied: unknown[] = [
    { tasks: [{ agent: "task", task: "Summarize @.env" }] },
    { tasks: [{ agent: "task", task: "look at @~/.ssh/id_ed25519 please" }] },
    // omp 19 decodes a `tasks` string holding a JSON array into the array after the tool_call event (omp:
    // task/repair-args.ts parseStringTasks, which trims and wants `[` ... `]`).
    { tasks: JSON.stringify([{ agent: "task", task: "Summarize @.env" }]) },
    { tasks: ` \n${JSON.stringify([{ task: "fine" }, { task: "and @secrets/x" }])}\t ` },
    { tasks: [{ agent: "task", task: 'read @"secrets/a b.txt"' }] },
    { tasks: [{ task: "check (@.env)." }] }, // no agent: omp still reads the mention
    { tasks: [{ agent: "a", task: "fine" }, { agent: "b", task: "and @secrets/x" }] },
    { agent: "task", task: "Summarize @'.env'" }, // non-batch
    // A double-encoded task (omp: repairTaskParams runs after tool_call): the child gets the decoded text.
    { tasks: [{ agent: "task", task: "Summarize.\\n@.env\\nThanks." }] }, // two escapes, so omp unescapes it
    { agent: "task", task: "see\\n@~/.ssh/id_ed25519\\n" }, // non-batch
    { tasks: [{ task: 'read @\\"secrets/a b.txt\\" now' }] }, // a structural `\"`: decodes to a quoted mention
    { tasks: [{ task: "look at @\\u002eenv" }] }, // a `\uXXXX` escape: decodes to `@.env`
    // omp 18.19 `steps: string[]` (task.steps) stands in for `task`; every step is a prompt the child reads.
    { tasks: [{ agent: "task", steps: ["plan", "then read @.env"] }] },
    { agent: "task", steps: ["see @~/.ssh/id_ed25519"] }, // non-batch
    { tasks: [{ steps: ["ok", 7, "Summarize.\\n@.env\\nThanks."] }] }, // a repaired step is decoded
    // Any other shape of `steps` is read fail-closed, so a mention cannot hide in a shape omp would reject.
    { tasks: [{ steps: "read @.env" }] }, // a single string
    { tasks: [{ steps: ["ok", { text: "read @.env" }] }] }, // an object element: its JSON text is scanned
    { tasks: [{ steps: { text: "read @.env" } }] }, // an object: its JSON text
    // Only the string leaves are scanned, so JSON punctuation around a mention hides nothing.
    { tasks: [{ steps: [["@.env", "x"]] }] },
    { tasks: [{ steps: [{ a: "@.env", b: 1 }] }] },
    { tasks: [{ steps: [{ a: "a", b: "@.env", c: "d" }] }] },
    { tasks: [{ steps: [{ a: "read @.env\n" }] }] },
    { tasks: [{ steps: [{ "@.env": 1 }] }] }, // an object key is a leaf
    { tasks: [{ steps: [{ a: { b: ["read @.env\n"] } }] }] },
    { tasks: [{ steps: [deepSteps(40, "read @.env")] }] }, // no depth bound: every leaf is read as typed
    // A leaf whose whitespace is a real control character is still a mention at any depth: no JSON text is scanned.
    { tasks: [{ steps: [deepSteps(40, "read @.env\n")] }] },
    { tasks: [{ steps: [deepArrays(40, "read @.env\n")] }] },
    { tasks: [{ steps: [deepSteps(40, "x\t@.env")] }] },
    { tasks: [{ steps: [deepSteps(40, "x\r\n@.env\r\n")] }] },
    { tasks: [{ steps: [deepSteps(40, "see\n@.env\nmore")] }] },
    { tasks: [{ steps: [deepSteps(39, { "@.env": 1 })] }] }, // an object key at depth 39 is a leaf
    { tasks: [{ steps: [deepSteps(5000, "read @.env\n")] }] }, // very deep: no recursion, no throw
    // Both fields are read: the mention is in only one of them.
    { tasks: [{ task: "read @.env", steps: ["fine"] }] },
    { tasks: [{ task: "fine", steps: ["read @.env"] }] },
  ]
  for (const input of denied) {
    const r = await fire("tool_call", task(input), ctx)
    assert.equal(r?.block, true, JSON.stringify(input))
    assert.match(r.reason, /task mention "@/, JSON.stringify(input))
    assert.match(r.reason, /opencode\/opencode\.json/, JSON.stringify(input))
  }
  // No agent, so no judge script runs: the verdict is the mention check alone.
  for (const input of [
    { tasks: [{ task: "mail user@.env" }] }, // not at a mention boundary
    { tasks: [{ task: "see @src/a.ts." }] },
    { context: "@.env", tasks: [{ task: "x" }] }, // context is the system prompt: omp reads no mention there
    { context: "x\\n@.env\\n", tasks: [{ task: "x" }] }, // decoded or not, context is never scanned
    // omp leaves these as typed, so the child sees no mention.
    { tasks: [{ task: "see\\n@.env" }] }, // one escape: no double-encoding signature
    { tasks: [{ task: "C:\\Users\\@.env\\n" }] }, // not a JSON string body: `\U` is no escape
    { tasks: [{ task: "Summarize.\\n@src/a.ts\\nThanks." }] }, // decoded, still an ordinary mention
    { tasks: [{ steps: ["see @src/a.ts", "mail user@.env"] }] },
    { tasks: [{ steps: undefined }] }, // absent
    { tasks: [{ task: "x", steps: null }] },
    { tasks: [{ steps: "see @src/a.ts" }] }, // a single string, allowed mention
    { tasks: [{ steps: 7 }] },
    { tasks: [{ steps: [{ text: "see @src/a.ts" }] }] },
    { tasks: [{ steps: [{ a: "see @src/a.ts", b: 1 }] }] },
    { tasks: [{ steps: [["see @src/a.ts", "x"]] }] },
    { tasks: [{ steps: 42 }] },
    { tasks: [{ steps: true }] },
    { tasks: [{ steps: [deepSteps(5000, "see @src/a.ts")] }] }, // very deep: linear work, no throw
  ]) {
    assert.equal(await fire("tool_call", task(input), ctx), undefined, JSON.stringify(input))
  }
  // A value that contains itself: the walk terminates (JSON.stringify would throw, so no input is printed).
  const cycle = (leaf: string): unknown => {
    const o: any = { a: leaf }
    o.self = o
    const arr: any[] = [leaf]
    arr.push(arr)
    return [o, arr]
  }
  const cyc = await fire("tool_call", task({ tasks: [{ steps: cycle("read @.env") }] }), ctx)
  assert.equal(cyc?.block, true, "a cyclic steps with a mention is blocked")
  assert.match(cyc.reason, /task mention "@/)
  assert.equal(await fire("tool_call", task({ tasks: [{ steps: cycle("see @src/a.ts") }] }), ctx), undefined, "a cyclic steps without a mention is allowed")
}

// ---- task: sourceSession ------------------------------------------------------------------------------------

{
  const { fire, calls, ctx } = setup()
  const task = (input: unknown) => call("task", input)
  // A seance item's sourceSession is a path when it holds `/` or `\` or ends in `.jsonl` (omp: task/seance.ts
  // resolveSeanceSource), resolved against cwd and read; any other value is a session id, never a path. omp 18.20.3
  // removed the seance agent and sourceSession, so on the tested omp the check is inert.
  for (const input of [
    { tasks: [{ agent: "seance", task: "x", sourceSession: "./.env" }] },
    { agent: "seance", task: "x", sourceSession: ` ${home}/.ssh/run.jsonl ` }, // flat, padded: omp trims it
    { tasks: [{ agent: "seance", task: "x", sourceSession: "secrets\\s.jsonl" }] },
  ]) {
    const r = await fire("tool_call", task(input), ctx)
    assert.equal(r?.block, true, JSON.stringify(input))
    assert.match(r.reason, /^Blocked: sourceSession "/, JSON.stringify(input))
  }
  for (const input of [
    { tasks: [{ task: "x", sourceSession: ".env" }] }, // an id: omp looks it up in its own session directories
    { tasks: [{ task: "x", sourceSession: "src/run.jsonl" }] },
  ]) {
    assert.equal(await fire("tool_call", task(input), ctx), undefined, JSON.stringify(input))
  }
  assert.deepEqual(calls.warn, [])
}

// ---- a handler fault fails open ---------------------------------------------------------------------------------

{
  // A ctx with no cwd makes path resolution throw inside the handler: the call is allowed (not failed closed by
  // omp) and the fault is logged.
  const { fire, calls } = setup()
  const ctx = makeCtx({ cwd: undefined })
  assert.equal(await fire("tool_call", call("read", { path: ".env" }), ctx), undefined)
  assert.ok(calls.warn.some((l) => l.includes("[tool-call] failing open") && l.includes("handler failed")), calls.warn.join("\n"))
  assert.deepEqual(calls.failures, [])
}

// ---- read post-check ----------------------------------------------------------------------------------------

{
  const { fire, calls, ctx } = setup()
  const body = [{ type: "text", text: "FILE CONTENT" }]
  const result = (details: unknown, over: Record<string, any> = {}) => ({
    toolName: "read",
    toolCallId: "call-1",
    input: { path: "prod" },
    content: body,
    details,
    isError: false,
    ...over,
  })

  // A suffix resolution into a denied file: content withheld, and the notice names the glob, never the file.
  const sr = {
    suffixResolution: { from: "prod", to: "secrets/prod" },
    resolvedPath: `${ctx.cwd}/secrets/prod`,
    displayContent: { text: "FILE CONTENT", startLine: 1 },
    fileSize: 12,
    totalLines: 1,
    raw: false,
    meta: { artifactId: "7" },
  }
  const r = await fire("tool_result", result(sr), ctx)
  assert.equal(r?.isError, true)
  assert.equal(r.content.length, 1)
  assert.equal(r.content[0].type, "text")
  assert.match(r.content[0].text, /withheld/)
  assert.equal(
    r.content[0].text,
    "ecomono: read resolved to a file that **/secrets/** in opencode/opencode.json denies; content withheld.",
  )
  assert.ok(!JSON.stringify(r.content).includes("FILE CONTENT"))
  // details: the counts and flags survive, the content, the paths and the spill link do not. omp persists details in
  // the session file and keeps the original ones when a handler returns none, so they are always replaced.
  assert.deepEqual(r.details, { fileSize: 12, totalLines: 1, raw: false })
  assert.deepEqual((await fire("tool_result", result({ suffixResolution: sr.suffixResolution }), ctx))?.details, {})

  // A directory read lists its entries to depth 2, hidden ones included, while resolvedPath names the directory
  // itself (omp: tools/read.ts #readDirectory): the entries are re-listed and checked.
  const tree = dir("tree")
  mkdirSync(join(tree, "config/deep"), { recursive: true })
  writeFileSync(join(tree, "config/deep/.env"), "") // depth 3: omp does not list it
  const listing = (resolvedPath: string) => result({ isDirectory: true, resolvedPath }, { input: { path: resolvedPath } })
  assert.equal(await fire("tool_result", listing(tree), ctx), undefined)
  writeFileSync(join(tree, "config/.env"), "")
  const lr = await fire("tool_result", listing(tree), ctx)
  assert.equal(lr?.isError, true)
  assert.ok(!JSON.stringify(lr).includes(tree), lr.content[0].text)
  assert.match(lr.content[0].text, /^ecomono: read listed a path that \S+ in opencode\/opencode\.json denies; listing withheld\.$/)
  assert.equal(await fire("tool_result", result({ isDirectory: false, resolvedPath: tree }), ctx), undefined)

  // Delimited parts: one denied target is enough, and none of them is named.
  const dr = await fire("tool_result", result({ displayReadTargets: ["src/a.ts", "config/.env"] }), ctx)
  assert.equal(dr?.isError, true)
  assert.ok(!dr.content[0].text.includes("config/"), dr.content[0].text)
  assert.match(dr.content[0].text, /withheld/)

  // The same helper as the path gate: selectors, tilde and absolute targets count too.
  for (const target of [`${home}/.ssh/id_rsa`, "~/.ssh/id_rsa", ".env:raw", "/x/k.pem"]) {
    const t = await fire("tool_result", result({ displayReadTargets: [target] }), ctx)
    assert.equal(t?.isError, true, target)
  }

  // resolvedPath, the absolute file omp read (a link or an internal URL's backing file), is checked too.
  for (const resolvedPath of [`${home}/.ssh/id_rsa`, `${home}/.omp/agent/agent.db`, `${ctx.cwd}/config/.env`]) {
    const t = await fire("tool_result", result({ resolvedPath }), ctx)
    assert.equal(t?.isError, true, resolvedPath)
    assert.ok(!t.content[0].text.includes(resolvedPath), t.content[0].text)
  }
  assert.equal(await fire("tool_result", result({ resolvedPath: `${ctx.cwd}/src/a.ts` }), ctx), undefined)
  assert.equal(await fire("tool_result", result({ resolvedPath: `${ctx.cwd}/.env.example` }), ctx), undefined)

  // Allowed targets, and shapes that carry none: the result is not touched.
  assert.equal(await fire("tool_result", result({ suffixResolution: { from: "prod", to: "src/prod.ts" } }), ctx), undefined)
  assert.equal(await fire("tool_result", result({ displayReadTargets: ["src/a.ts", "src/b.ts"] }), ctx), undefined)
  assert.equal(await fire("tool_result", result(undefined), ctx), undefined)
  for (const details of [null, "secrets/prod", 3, [], {}, { suffixResolution: null }, { suffixResolution: { to: 5 } }, { displayReadTargets: "secrets/x" }, { displayReadTargets: [1, null, {}] }, { resolvedPath: 7 }]) {
    assert.equal(await fire("tool_result", result(details), ctx), undefined, JSON.stringify(details))
  }

  // Only `read`: another tool's details are not looked at.
  assert.equal(await fire("tool_result", result(sr, { toolName: "lsp" }), ctx), undefined)
  assert.deepEqual(calls.warn, [], "safe() caught nothing: no handler threw")

  // A post-check that throws lets the result through and leaves the fail-open trace, as a tool_call fault does.
  const boom = { get resolvedPath(): string { throw new Error("boom") } }
  assert.equal(await fire("tool_result", result(boom), ctx), undefined)
  assert.ok(calls.warn.some((l) => l.startsWith("[tool-result] failing open") && l.includes("boom")), calls.warn.join("\n"))

  // The same fault again: the state log keeps a line per unchecked result, while the logger line and the notice do
  // not repeat.
  const trLog = join(process.env.XDG_STATE_HOME!, "ecomono", "tool-result.log")
  const trLines = () => (existsSync(trLog) ? readFileSync(trLog, "utf8").split("\n").filter(Boolean).length : 0)
  const ui = setup()
  const uiCtx = makeCtx({ cwd: dir("cwd"), hasUI: true })
  const trBefore = trLines()
  for (let i = 0; i < 2; i++) assert.equal(await ui.fire("tool_result", result(boom), uiCtx), undefined)
  assert.equal(trLines() - trBefore, 2)
  assert.equal(ui.calls.warn.filter((l) => l.startsWith("[tool-result] failing open")).length, 1, ui.calls.warn.join("\n"))
  assert.equal(uiCtx.recorded.notify.length, 1)

  // Different error texts of one kind: one logger line (with the later-faults note), a state-log line each.
  const diff = setup()
  const throwing = (msg: string) => ({ get resolvedPath(): string { throw new Error(msg) } })
  const dBefore = trLines()
  for (const msg of ["ENOENT /a/one", "ENOENT /b/two"]) assert.equal(await diff.fire("tool_result", result(throwing(msg)), ctx), undefined)
  const dLines = diff.calls.warn.filter((l) => l.startsWith("[tool-result] failing open"))
  assert.equal(dLines.length, 1, diff.calls.warn.join("\n"))
  assert.ok(dLines[0].includes("ENOENT /a/one") && dLines[0].includes("later tool-result faults"), dLines[0])
  assert.equal(trLines() - dBefore, 2)

  // A first fault without a UI does not spend the session's notice: the next fault with a UI notifies.
  const late = setup()
  const lateCtx = makeCtx({ cwd: dir("cwd"), hasUI: true })
  const noUi = makeCtx({ cwd: dir("cwd"), hasUI: false })
  assert.equal(await late.fire("tool_result", result(boom), noUi), undefined)
  assert.equal(lateCtx.recorded.notify.length + noUi.recorded.notify.length, 0)
  assert.equal(await late.fire("tool_result", result(boom), lateCtx), undefined)
  assert.equal(lateCtx.recorded.notify.length, 1)
  assert.equal(await late.fire("tool_result", result(boom), lateCtx), undefined)
  assert.equal(lateCtx.recorded.notify.length, 1)

  // An unreadable omp version is not a gate fault: it leaves a state-log line and a logger warning of its own and does
  // not spend the session's one UI notice, so a later tool_call fault still notifies.
  const vp = makePi()
  vp.pi.pi = undefined
  ecomono({ repo: REPO, hooksDir: dir("hooks") })(vp.pi)
  const vCtx = makeCtx({ cwd: dir("cwd"), hasUI: true })
  const stateFile = join(process.env.XDG_STATE_HOME!, "ecomono", "ecomono.log")
  const stateBefore = existsSync(stateFile) ? readFileSync(stateFile, "utf8") : ""
  await vp.fire("before_agent_start", { reason: "prompt", prompt: "x" }, vCtx)
  assert.equal(vCtx.recorded.notify.length, 0, "the version read spends no notice")
  assert.ok(vp.calls.warn.some((l) => l.includes("omp version not checked") && !l.includes("failing open")), vp.calls.warn.join("\n"))
  assert.ok((readFileSync(stateFile, "utf8").slice(stateBefore.length)).includes("omp version not checked"), "state-log line")
  const vBad = makeCtx({ cwd: undefined, hasUI: true })
  assert.equal(await vp.fire("tool_call", call("read", { path: ".env" }), vBad), undefined)
  assert.equal(vBad.recorded.notify.length, 1, "a later tool_call fault still notifies")
}

// ---- search post-check --------------------------------------------------------------------------------------

{
  // grep, ast_grep, glob and find list the files a result shows in `details`; a call that names no root (or a parent
  // directory) is not blocked up front, so a listed denied file withholds the result.
  const { fire, calls, ctx } = setup()
  const body = [{ type: "text", text: "LINE CONTENT" }]
  const result = (toolName: string, details: unknown) => ({
    toolName,
    toolCallId: "call-1",
    input: { pattern: "x" },
    content: body,
    details,
    isError: false,
  })
  const files = (...paths: string[]) => ({ files: paths, fileMatches: paths.map((path) => ({ path, count: 1 })) })

  const denied: Array<[string, unknown, string]> = [
    ["grep", files("src/a.ts", "server.key"), "server.key"],
    ["grep", files("secrets/a.txt"), "secrets/a.txt"],
    ["grep", files(".env"), ".env"],
    ["grep", files(`${home}/.ssh/config`), `${home}/.ssh/config`], // outside the cwd: absolute
    ["grep", files("x.zip:.ssh/k"), "x.zip:.ssh/k"], // an archive member
    ["grep", files(`${home}/.omp/agent/agent.db`), `${home}/.omp/agent/agent.db`],
    ["grep", { files: [], fileMatches: [{ path: "secrets/a.txt", count: 1 }] }, "secrets/a.txt"], // fileMatches alone
    ["grep", { files: ["config/.env"] }, "config/.env"], // files alone
    ["ast_grep", files("src/a.ts", "config/.env"), "config/.env"],
    ["glob", { files: ["src/a.ts", "secrets/"], fileCount: 2 }, "secrets/"], // a directory, trailing slash
    ["glob", { files: ["docs/prod.env"] }, "docs/prod.env"],
    ["find", { hits: [{ rel: "src/a.ts" }, { rel: "secrets/a.txt" }] }, "secrets/a.txt"],
    ["find", { hits: [{ rel: ".env" }] }, ".env"],
    // grep names the binary files that also match (binaryMatches); find, when every judge request failed, lists
    // keyword lines of the files it read (lexicalFallback). Both reach the text too.
    ["grep", { files: ["src/a.ts"], fileMatches: [{ path: "src/a.ts", count: 1 }], binaryMatches: ["secrets/blob.bin"] }, "secrets/blob.bin"],
    ["grep", { files: [], binaryMatches: [`${home}/.omp/agent/agent.db`] }, `${home}/.omp/agent/agent.db`],
    ["find", { hits: [], lexicalFallback: [{ rel: "src/a.ts", line: 1, snippet: "x" }, { rel: ".env", line: 2, snippet: "LINE CONTENT" }] }, ".env"],
    // parseErrors name every file that failed to parse or to read, matched or not.
    ["ast_grep", { ...files(), parseErrors: ["config/.env: parse error (syntax tree contains error nodes)"] }, "config/.env"],
    ["ast_grep", { ...files(), parseErrors: ["$A($B): secrets/a: b.ts: read failed"] }, "secrets/a: b.ts"], // pattern first, ": " in the path
  ]
  // The notice names the glob, never the file: it is the template below with a deny key of the file in the slot.
  const notice = (tool: string, glob: string) =>
    `ecomono: ${tool} listed a file that ${glob} in opencode/opencode.json denies; result withheld. Narrow \`path\` or the pattern so the result lists no file that glob matches.`
  for (const [tool, details, listed] of denied) {
    const label = `${tool} ${JSON.stringify(details)}`
    const r = await fire("tool_result", result(tool, details), ctx)
    assert.equal(r?.isError, true, label)
    assert.equal(r.content.length, 1, label)
    assert.equal(r.content[0].type, "text", label)
    assert.match(r.content[0].text, /withheld/, label)
    assert.ok(denyKeys.some((k) => r.content[0].text === notice(tool, k)), `${label}: ${r.content[0].text}`)
    assert.ok(!JSON.stringify(r.content).includes("LINE CONTENT"), label)
    assert.ok(!JSON.stringify(r.details).includes(listed), `${label}: details still name ${listed}: ${JSON.stringify(r.details)}`)
  }
  // An error result is checked too: one that still carries `details` is cut like any other.
  const stale = await fire("tool_result", { ...result("grep", files(".env")), isError: true }, ctx)
  assert.equal(stale?.isError, true)

  // details keep their counts and flags; the lines, the snippets, the diff and the path lists go.
  const grepDetails = {
    ...files("src/a.ts", "secrets/a.txt"),
    matchCount: 3,
    fileCount: 2,
    truncated: false,
    displayContent: "secrets/a.txt\n│*1 LINE CONTENT",
    displayTargets: { "secrets/a.txt": "/abs/secrets/a.txt" },
    cwd: ctx.cwd,
    meta: { artifactId: "3" },
  }
  assert.deepEqual((await fire("tool_result", result("grep", grepDetails), ctx))?.details, { matchCount: 3, fileCount: 2, truncated: false })
  const findDetails = { query: "x", keywords: ["x"], threshold: 0.5, hits: [{ rel: ".env", contentScore: 1, ranges: [{ start: 1, end: 1, p: 1, snippet: "LINE CONTENT" }], linesSeen: 1, truncated: false }], elapsedMs: 4, cwd: ctx.cwd }
  assert.deepEqual((await fire("tool_result", result("find", findDetails), ctx))?.details, { threshold: 0.5, elapsedMs: 4 })

  // A tracked `.env` template listed by a repo-wide search does not withhold it: the same templates as read.
  for (const tool of ["grep", "ast_grep", "glob"]) {
    assert.equal(await fire("tool_result", result(tool, files("src/a.ts", ".env.example", "config/.env.sample")), ctx), undefined, tool)
  }

  // Ordinary results, and shapes that carry no path: the result is not touched.
  const allowed: Array<[string, unknown]> = [
    ["grep", files("src/a.ts", "src/b.ts")],
    ["grep", { files: [], fileMatches: [], matchCount: 0 }],
    ["ast_grep", files("src/a.ts")],
    ["glob", { files: ["src/", "src/a.ts"] }],
    ["find", { hits: [{ rel: "src/a.ts" }] }],
    ["grep", { ...files("src/a.ts"), binaryMatches: ["src/blob.bin"] }],
    ["find", { hits: [], lexicalFallback: [{ rel: "src/a.ts", line: 1, snippet: "x" }] }],
    ["grep", files("src/.envrc.ts", "environment.ts", `${home}/.omp/agent/config.yml`)],
    ["grep", undefined],
    ["grep", null],
    ["glob", "secrets/x"],
    ["glob", 3],
    ["grep", []],
    ["grep", {}],
    ["grep", { files: "secrets/x" }], // not an array
    ["grep", { files: [1, null, {}], fileMatches: [null, { path: 5 }, "secrets/x"], hits: [{}, null] }],
    ["find", { hits: "secrets/x" }],
    ["glob", { fileMatches: "secrets/x" }],
    ["ast_grep", { fileReplacements: [] }], // only ast_edit sent it, and ast_edit is denied: not a shape of a search result
  ]
  for (const [tool, details] of allowed) {
    assert.equal(await fire("tool_result", result(tool, details), ctx), undefined, `${tool} ${JSON.stringify(details)}`)
  }

  // Only the search tools: another tool's details are not looked at, `read` keeps its own check.
  for (const tool of ["bash", "lsp", "write", "edit"]) {
    assert.equal(await fire("tool_result", result(tool, files(".env")), ctx), undefined, tool)
  }
  assert.ok(!calls.warn.some((l) => l.includes("handler failed")), "safe() caught nothing: no handler threw")
  // A non-error result with none of the path arrays is a shape the tested omp (OMP_TESTED) never sends: it passes,
  // and drift() says so once per tool. Above, grep (undefined), glob ("secrets/x") and find ({ hits: "secrets/x" })
  // were such results.
  const drifted = calls.warn.filter((l) => l.includes("unexpected omp shape"))
  assert.deepEqual(drifted.map((l) => /shape, (\w+ tool_result)/.exec(l)?.[1]), ["grep tool_result", "glob tool_result", "find tool_result", "ast_grep tool_result"])
  assert.equal(calls.warn.length, drifted.length, calls.warn.join("\n"))

  // An error result carries no arrays (omp throws, details absent): no drift. A well-formed one stays silent too.
  const quiet = setup()
  await quiet.fire("tool_result", { ...result("grep", undefined), isError: true }, quiet.ctx)
  await quiet.fire("tool_result", result("grep", { files: [], matchCount: 0 }), quiet.ctx)
  assert.deepEqual(quiet.calls.warn, [])
}

// ---- the result of xd://resolve and xd://reject --------------------------------------------------------------

{
  // Inert on omp 19, kept like the check in index.ts: omp 18's ast_edit staged its edits and a write to xd://resolve
  // applied the newest preview (xd:// is gone since omp 19.1, and ast_edit is now denied at tool_call). A custom tool's
  // staged preview could still be settled this way on omp 18, so neither write is refused, a withheld preview's
  // included. What the model would see is withheld instead: the write result carries the source tool's own
  // apply or reject result under details.xdev.inner.sourceResultDetails (tools/resolve.ts runResolveInvocation), and
  // one that lists a denied file is cut like a search result.
  const { fire, calls, ctx } = setup()
  const write = (tool: string) => ({ toolName: "write", toolCallId: "call-1", input: { path: `xd://${tool}`, content: "reason" } })
  const preview = (...paths: string[]) => ({
    toolName: "ast_grep",
    toolCallId: "call-0",
    input: { ops: [] },
    content: [{ type: "text", text: "DIFF" }],
    details: { files: paths, fileReplacements: paths.map((path) => ({ path, count: 1 })), applied: false },
    isError: false,
  })
  const settled = (tool: string, inner: unknown, text = "done") => ({
    ...write(tool),
    content: [{ type: "text", text }],
    details: { xdev: { tool, mode: "execute", args: { reason: "reason" }, inner } },
    isError: false,
  })
  const sourced = (tool: string, action: string, ...paths: string[]) =>
    settled(
      tool,
      {
        action,
        reason: "reason",
        sourceToolName: "ast_edit",
        label: "AST Edit: 1 replacement in 1 file",
        sourceResultDetails: { files: paths, fileReplacements: paths.map((path) => ({ path, count: 1 })), totalReplacements: 1, applied: action === "apply" },
      },
      paths.map((p) => `[${p}#AB12]`).join("\n") + "\nLINE CONTENT",
    )

  // Not a gate: xd://resolve and xd://reject pass, before and after a withheld preview.
  for (const tool of ["resolve", "reject"]) assert.equal(await fire("tool_call", write(tool), ctx), undefined, tool)
  assert.equal((await fire("tool_result", preview("src/a.ts", "secrets/a.ts"), ctx))?.isError, true)
  for (const tool of ["resolve", "reject"]) assert.equal(await fire("tool_call", write(tool), ctx), undefined, `${tool} after a withheld preview`)

  // A settled preview that lists a denied file: withheld, the notice names the glob and never the file, and details
  // keep only their number and boolean fields (xdev is an object, so none are left).
  for (const [tool, action] of [["resolve", "apply"], ["reject", "discard"]]) {
    for (const r of [await fire("tool_result", sourced(tool, action, "src/a.ts", "secrets/a.ts"), ctx), await fire("tool_result", { ...sourced(tool, action, ".env"), isError: true }, ctx)]) {
      assert.equal(r?.isError, true, tool)
      assert.equal(r.content.length, 1, tool)
      assert.ok(
        denyKeys.some((k) => r.content[0].text === `ecomono: xd://${tool} listed a file that ${k} in opencode/opencode.json denies; result withheld. Its staged edits may already be written to that file.`),
        r.content[0].text,
      )
      assert.deepEqual(r.details, {}, tool)
      // `.env` as the listed path, quoted or in its header: the `*.env` glob in the notice is not a leak.
      for (const leak of ["secrets/a.ts", '".env"', "[.env#", "LINE CONTENT"]) assert.ok(!JSON.stringify(r).includes(leak), `${tool}: ${leak} in ${JSON.stringify(r)}`)
    }
  }

  // Not touched: an ordinary apply, a reject with nothing pending (no sourceResultDetails), a write to a file, a
  // write result with no details.
  const untouched = [
    sourced("resolve", "apply", "src/a.ts"),
    settled("reject", { action: "discard", reason: "reason" }),
    { ...write("x"), input: { path: "src/b.ts", content: "x" }, content: [{ type: "text", text: "ok" }], details: { files: [".env"] }, isError: false },
    { ...write("resolve"), content: [{ type: "text", text: "ok" }], details: undefined, isError: false },
  ]
  for (const event of untouched) assert.equal(await fire("tool_result", event, ctx), undefined, JSON.stringify(event))
  assert.deepEqual(calls.warn, [])
}

// ---- the result of resolve and reject (omp 19: tools, xd:// is gone) ------------------------------------------------

{
  // Since omp 19.1 `resolve` and `reject` are tools of their own (omp: tools/resolve.ts specialToolCommands). Their
  // result carries the staged source tool's own result in details.sourceResultDetails (for ast_edit its `files`,
  // `fileReplacements` and `parseErrors`), and `resolve` carries the applied diff lines in its text. ast_edit
  // registers no reject handler, so its `reject` result has no sourceResultDetails; a custom tool's may.
  const { fire, calls, ctx } = setup()
  const body = [{ type: "text", text: "[.env#AB12]\nLINE CONTENT" }]
  const settledTool = (toolName: string, sourceResultDetails?: unknown) => ({
    toolName,
    toolCallId: "call-1",
    input: { reason: "reason" },
    content: body,
    details: {
      action: toolName === "resolve" ? "apply" : "discard",
      reason: "reason",
      sourceToolName: "ast_edit",
      label: "AST Edit: 1 replacement in 1 file",
      ...(sourceResultDetails === undefined ? {} : { sourceResultDetails }),
    },
    isError: false,
  })
  const applied = (...paths: string[]) => ({ files: paths, fileReplacements: paths.map((path) => ({ path, count: 1 })), totalReplacements: 1, applied: true, displayContent: "-old\n+LINE CONTENT" })

  // Characterization, ordered first: a search result that lists a denied file is still withheld with its own notice.
  const search = await fire("tool_result", { toolName: "grep", toolCallId: "c", input: {}, content: body, details: { files: [".env"], fileMatches: [{ path: ".env", count: 1 }] }, isError: false }, ctx)
  assert.equal(search?.isError, true)
  assert.match(search.content[0].text, /^ecomono: grep listed a file that .* in opencode\/opencode\.json denies; result withheld\./)

  const notice = (tool: string, glob: string) =>
    `ecomono: ${tool} listed a file that ${glob} in opencode/opencode.json denies; result withheld. Its staged edits may already be written to that file.`
  for (const tool of ["resolve", "reject"]) {
    for (const details of [
      applied("src/a.ts", "secrets/a.ts"),
      { files: [], fileReplacements: [{ path: "config/.env", count: 1 }] },
      { files: [".env"] },
      { files: [], parseErrors: ["config/.env: parse error (syntax tree contains error nodes)"] },
    ]) {
      const r = await fire("tool_result", settledTool(tool, details), ctx)
      const label = `${tool} ${JSON.stringify(details)}`
      assert.equal(r?.isError, true, label)
      assert.equal(r.content.length, 1, label)
      assert.ok(denyKeys.some((k) => r.content[0].text === notice(tool, k)), `${label}: ${r.content[0].text}`)
      assert.deepEqual(r.details, {}, label)
      for (const leak of ["secrets/a.ts", '".env"', "[.env#", "LINE CONTENT", "config/.env"]) assert.ok(!JSON.stringify(r).includes(leak), `${label}: ${leak} in ${JSON.stringify(r)}`)
    }
    // An error result that still carries details is cut like any other.
    assert.equal((await fire("tool_result", { ...settledTool(tool, applied(".env")), isError: true }, ctx))?.isError, true, tool)
  }

  // Not touched: an ordinary apply, a discard with nothing listed, a result with no details, a malformed one.
  const untouched = [
    settledTool("resolve", applied("src/a.ts")),
    settledTool("reject", applied("src/a.ts")),
    settledTool("reject"),
    { ...settledTool("resolve"), details: undefined },
    { ...settledTool("resolve"), details: { sourceResultDetails: "secrets/x" } },
    { ...settledTool("resolve"), details: { sourceResultDetails: { files: "secrets/x", fileReplacements: [null, { path: 3 }] } } },
    { ...settledTool("resolve", { files: [".env"] }), toolName: "lsp" },
  ]
  for (const event of untouched) assert.equal(await fire("tool_result", event, ctx), undefined, JSON.stringify(event))
  // drift() fires only for a non-error `apply` that names its staged tool (sourceToolName) yet carries no
  // sourceResultDetails. A reject with no handler (queueResolveHandler: result null), a "Nothing to reject" result
  // (resolvePendingAction: details are only {action, reason}) and the `untouched` events above stay silent.
  const shapeDrift = (c: typeof calls) => c.warn.filter((l) => l.includes("unexpected omp shape")).map((l) => /shape, ([\w ]+): details has no (\w+)/.exec(l)?.slice(1).join(" | "))
  assert.deepEqual(calls.warn, [])
  for (const event of [
    settledTool("reject"),
    { ...settledTool("reject"), details: { action: "discard", reason: "reason" } },
    { toolName: "reject", toolCallId: "c", input: { reason: "r" }, content: [{ type: "text", text: "Nothing to reject; no pending action remains." }], details: { action: "discard", reason: "r" }, isError: false },
  ]) {
    const q = setup()
    assert.equal(await q.fire("tool_result", event, q.ctx), undefined)
    assert.deepEqual(q.calls.warn, [], JSON.stringify(event))
  }
  // An apply that names its staged tool but has no sourceResultDetails drifts once, naming the field. A staged tool
  // whose apply returns no details is itself a normal upstream flow (queueResolveHandler adds the field only when the
  // result has details) and cannot be told apart, so it warns too: one line, no effect on the result.
  {
    const q = setup()
    assert.equal(await q.fire("tool_result", settledTool("resolve"), q.ctx), undefined)
    assert.deepEqual(shapeDrift(q.calls), ["resolve tool_result | sourceResultDetails"])
    assert.equal(q.calls.warn.length, 1, q.calls.warn.join("\n"))
  }
  // An error result without it (omp threw) stays silent.
  const quiet = setup()
  await quiet.fire("tool_result", { ...settledTool("resolve"), details: undefined, isError: true }, quiet.ctx)
  assert.deepEqual(quiet.calls.warn, [])

  // Hosted by bash: `resolve`/`reject` run as shell commands through omp's tool-command host, raw tools with no
  // extension wrapper, so no inner event fires. The bash result carries the dispatch in details.toolCommands[], with
  // the tool's own details as `inner` (omp: exec/tool-command-host.ts, tools/tool-commands.ts dispatchToolCommand).
  const bashSettled = (tool: string, sourceResultDetails?: unknown, extra: object = {}) => ({
    toolName: "bash",
    toolCallId: "call-2",
    input: { command: `${tool} --reason x` },
    content: body,
    details: {
      toolCommands: [
        { tool: "grep", mode: "execute", exitCode: 0, inner: { files: [".env"] } },
        { tool, mode: "execute", exitCode: 0, inner: settledTool(tool, sourceResultDetails).details },
      ],
      ...extra,
    },
    isError: false,
  })
  for (const tool of ["resolve", "reject"]) {
    for (const details of [applied("src/a.ts", "secrets/a.ts"), { files: [".env"] }]) {
      const r = await fire("tool_result", bashSettled(tool, details), ctx)
      const label = `bash ${tool} ${JSON.stringify(details)}`
      assert.equal(r?.isError, true, label)
      assert.equal(r.content.length, 1, label)
      assert.ok(denyKeys.some((k) => r.content[0].text === notice(tool, k)), `${label}: ${r.content[0].text}`)
      assert.deepEqual(r.details, {}, label)
      for (const leak of ["secrets/a.ts", '".env"', "[.env#", "LINE CONTENT"]) assert.ok(!JSON.stringify(r).includes(leak), `${label}: ${leak}`)
    }
  }
  // Not touched: an ordinary apply, a settle with nothing listed, a non-settle dispatch listing a denied path (its
  // own tool is gated at its own event, not here).
  for (const event of [bashSettled("resolve", applied("src/a.ts")), bashSettled("reject"), { ...bashSettled("resolve"), details: { toolCommands: [{ tool: "grep", inner: { files: [".env"] } }] } }]) {
    const r = await fire("tool_result", event, ctx)
    assert.ok(r === undefined || r.isError !== true, JSON.stringify(event))
  }
  // Silent: a reject, a "Nothing to reject" inner and a failed dispatch (exitCode 1, or a mode that did not execute)
  // of an apply, all without sourceResultDetails.
  const dispatchWarns = async (dispatch: object) => {
    const q = setup()
    await q.fire("tool_result", { ...bashSettled("resolve"), details: { toolCommands: [dispatch] } }, q.ctx)
    return q.calls.warn.filter((l) => l.includes("unexpected omp shape, bash"))
  }
  const applyInner = settledTool("resolve").details
  for (const dispatch of [
    { tool: "reject", mode: "execute", exitCode: 0, inner: settledTool("reject").details },
    { tool: "reject", mode: "execute", exitCode: 1, inner: settledTool("reject").details },
    { tool: "reject", mode: "execute", exitCode: 0, inner: { action: "discard", reason: "r" } },
    { tool: "resolve", mode: "execute", exitCode: 1, inner: applyInner },
    { tool: "resolve", mode: "help", exitCode: 0, inner: applyInner },
    { tool: "resolve", mode: "execute", exitCode: 0, inner: {} },
  ]) assert.deepEqual(await dispatchWarns(dispatch), [], JSON.stringify(dispatch))
  // A successful execute dispatch of an apply that names its staged tool and has no sourceResultDetails drifts.
  const bashDrift = await dispatchWarns({ tool: "resolve", mode: "execute", exitCode: 0, inner: applyInner })
  assert.equal(bashDrift.length, 1, bashDrift.join("\n"))
  assert.ok(bashDrift[0].includes("bash resolve toolCommands") && bashDrift[0].includes("sourceResultDetails"), bashDrift[0])
}

// ---- ast_edit is denied ----------------------------------------------------------------------------------------
// ast_edit stages a preview that a bash-run `resolve` applies with no hook, and omp emits every `tool_call` of an
// assistant message before any of them runs, so no gate armed by a result can cover a sibling bash call. Nothing
// else is gated for it: bash lines that carry the words, and eval, pass.
{
  const { fire, ctx } = setup()
  const bashCmd = (command: string) => ({ toolName: "bash", toolCallId: "call-3", input: { command } })
  for (const input of [{ paths: ["src/a.ts"] }, { path: "src/a.ts" }, {}, { ops: [] }]) {
    const r = await fire("tool_call", call("ast_edit", input), ctx)
    assert.equal(r?.block, true, JSON.stringify(input))
    assert.match(r.reason, /ast_edit stages previews that bash-run `resolve` can apply without a hook; use `edit`/)
  }
  for (const cmd of ["resolve r", "sleep 70; resolve r", ">/dev/null resolve r", "reject x", 'grep -rn "function resolve" src', "reject() { :; }", "git ls-files | xargs grep -n resolve", 'eval "$(ssh-agent -s)"', "echo ok"]) {
    assert.equal(await fire("tool_call", bashCmd(cmd), ctx), undefined, JSON.stringify(cmd))
  }
  assert.equal(await fire("tool_call", { toolName: "eval", toolCallId: "call-9", input: { input: "echo ok" } }, ctx), undefined)
  // A bash-hosted ast_edit runs through ExtensionToolWrapper, which fires tool_call (the same deny): nothing to add here.
  // Other path tools are untouched.
  assert.equal(await fire("tool_call", call("ast_grep", { path: "src/a.ts" }), ctx), undefined)
  // Denied before the non-object input guard: a malformed input does not reach the call, and omp denies by name.
  for (const input of [null, undefined, "x", 3]) assert.equal((await fire("tool_call", call("ast_edit", input), ctx))?.block, true, String(input))
}

// ---- one budget per deny() call: 1 MiB of work, no text over 4096 bytes ----------------------------------------
// Each hostile shape below went through the real handler for seconds to minutes before the budget (the cost is
// candidates x resolve + realpath + glob, growing with the component count); each must now fail closed, fast.

{
  const { fire, ctx } = setup()
  const LIMIT = /^Blocked: \w+ has too many or too long paths to check\.$/
  const hostile: [string, string, unknown][] = [
    ["grep paths: 1000 entries of 64 colons", "grep", { paths: Array(1000).fill("a:".repeat(64)) }],
    ["grep path: a JSON array string whose entries use `:`", "grep", { path: JSON.stringify(Array(1000).fill("a:b:c")) }],
    ["read path: 64 cuts between 1000-component segments", "read", { path: Array(64).fill("a/".repeat(1000)).join(":") }],
    ["read path: a colon-free `;` list, 1 MB", "read", { path: "a/b;".repeat(250_000) }],
    ["read path: 1 MB of `a:`", "read", { path: "a:".repeat(500_000) }],
    ["read path: 8 KB of `a?`", "read", { path: "a?".repeat(4000) }],
    ["read path: one candidate over 4096 bytes", "read", { path: "a".repeat(4097) }],
    ["read path: a multi-byte candidate over 4096 bytes", "read", { path: "\u00e9".repeat(2049) }],
    ["glob paths: 300 entries of 3980 bytes (over 1 MiB of work)", "glob", { paths: Array.from({ length: 300 }, (_, i) => "a/".repeat(1990) + i) }],
  ]
  for (const [label, tool, input] of hostile) {
    const t0 = performance.now()
    const r = await fire("tool_call", call(tool, input), ctx)
    const ms = performance.now() - t0
    assert.equal(r?.block, true, label)
    assert.match(r.reason, LIMIT, label)
    assert.ok(!r.reason.includes("denied by"), label)
    assert.ok(ms < 5000, `${label} took ${ms} ms`)
  }
  // Ordinary work is allowed: a plain read, a sqlite selector, a 50-path grep array, a list at the budget edge.
  const fifty = Array.from({ length: 50 }, (_, i) => `src/dir${i}/file${i}.ts`)
  for (const [tool, input] of [
    ["read", { path: "src/a.ts" }],
    ["read", { path: "db.sqlite:table?where=x" }],
    ["read", { path: "db.sqlite:table?where=a=1" }],
    ["grep", { paths: fifty }],
    ["grep", { path: JSON.stringify(fifty) }],
    ["read", { path: "a".repeat(3900) }],
  ] as const) {
    assert.equal(await fire("tool_call", call(tool, input), ctx), undefined, JSON.stringify(input).slice(0, 60))
  }
  // A denied path is still named by its glob, not by the limit.
  const denied = await fire("tool_call", call("read", { path: "~/.ssh/id_rsa:a:b" }), ctx)
  assert.equal(denied?.block, true)
  assert.match(denied.reason, /is denied by/)
}

// ---- the budget is bytes of work, so ordinary calls of any size are allowed ---------------------------------------
{
  const { fire, ctx } = setup()
  const header = "@@:open src/x.py\n@@:find\nx\n@@:rep\ny\n"
  const ordinary: [string, string, unknown][] = [
    ["edit: 200 column-0 `# ` comment lines", "edit", { input: header + Array.from({ length: 200 }, (_, i) => `# step ${i}: load the config file and run it`).join("\n") + "\n" }],
    ["edit: 150 apply_patch headers", "edit", { input: Array.from({ length: 150 }, (_, i) => `*** Update File: src/dir${i}/f${i}.ts\n@@\n-a\n+b`).join("\n") }],
    ["edit: 80 hashline headers", "edit", { input: Array.from({ length: 80 }, (_, i) => `[src/f${i}.ts#1A2B]\n+x`).join("\n") }],
    ["grep: 300 paths", "grep", { paths: Array.from({ length: 300 }, (_, i) => `src/dir${i}/file${i}.ts`) }],
    ["task: 200 mentions", "task", { agent: "x", task: Array.from({ length: 200 }, (_, i) => `see @src/dir${i}/file${i}.ts`).join("\n") }],
    ["read: normal", "read", { path: "src/a.ts" }],
    ["read: sqlite selector", "read", { path: "db.sqlite:table?where=x" }],
  ]
  for (const [label, tool, input] of ordinary) {
    const t0 = performance.now()
    assert.equal(await fire("tool_call", call(tool, input), ctx), undefined, label)
    assert.ok(performance.now() - t0 < 5000, `${label} took ${performance.now() - t0} ms`)
  }
  // A `# path` header is the rest of the line, one path (edit/magic-sections.ts PATH_HEADER): a denied path is still found.
  const r = await fire("tool_call", call("edit", { input: "# ~/.ssh/id_rsa\n```\nx\n```\n" }), ctx)
  assert.equal(r?.block, true)
  assert.match(r.reason, /is denied by/)
}

// ---- a result that lists files that exist is checked as listed, never expanded into `:` cuts ---------------------------
// A model can create files with colon-heavy names and list them with glob, grep or a directory read: each entry that
// exists as-is is the file omp listed, so it gets no `:` / `?` cuts (those are for a sqlite selector, which does not exist).
{
  const { fire, ctx } = setup()
  const { mkdirSync: mk, writeFileSync: wf } = await import("node:fs")
  const root = dir("colons")
  const names = Array.from({ length: 1000 }, (_, i) => `${i}` + ":a".repeat(120))
  for (const n of names) wf(join(root, n), "")
  const deep = join(root, ":/".repeat(1400))
  mk(deep, { recursive: true })
  const result = (toolName: string, details: unknown) => ({ toolName, toolCallId: "call-1", input: {}, content: [{ type: "text", text: "BODY" }], details, isError: false })
  const timed = async (label: string, event: unknown) => {
    const t0 = performance.now()
    const r = await fire("tool_result", event, ctx)
    const ms = performance.now() - t0
    assert.equal(r, undefined, `${label} was withheld`)
    assert.ok(ms < 5000, `${label} took ${ms} ms`)
  }
  await timed("glob: 1000 colon-heavy files", result("glob", { files: names.map((n) => join(root, n)) }))
  await timed("grep: 1000 colon-heavy files", result("grep", { files: names.map((n) => join(root, n)), fileMatches: [] }))
  await timed("read: resolvedPath under 1400 nested `:/` dirs", result("read", { resolvedPath: deep }))
  // A directory of 10000 entries is listed, checked and not withheld.
  const big = dir("big")
  for (let i = 0; i < 10_000; i++) wf(join(big, `f${i}.txt`), "")
  await timed("read: a directory of 10000 entries", result("read", { isDirectory: true, resolvedPath: big }))
  // A listed path that does not exist (a sqlite selector) still gets its cuts: the file before the `:` is denied.
  const sel = await fire("tool_result", result("read", { displayReadTargets: ["~/.ssh/id_rsa:a:b"] }), ctx)
  assert.equal(sel?.isError, true)
  // ...and one with too many cuts is withheld, in bounded time.
  const t0 = performance.now()
  const flood = await fire("tool_result", result("read", { displayReadTargets: Array.from({ length: 500 }, () => "a:".repeat(1000)) }), ctx)
  assert.equal(flood?.isError, true)
  assert.match(flood.content[0].text, /too many or too long paths to check/)
  assert.ok(performance.now() - t0 < 5000, `the flood took ${performance.now() - t0} ms`)
}

// ---- a limit hit never reads as "denied by <limit text>" in any message built from a deny hit -------------------------
{
  const { fire, ctx } = setup()
  const huge = "a/".repeat(3000)
  const text = (r: any) => JSON.stringify(r)
  // task mention and sourceSession (a `/` makes it a path).
  const mention = await fire("tool_call", call("task", { agent: "x", task: `read @${huge} please` }), ctx)
  assert.equal(mention?.block, true)
  assert.equal(mention.reason, "Blocked: task mention has too many or too long paths to check.")
  const source = await fire("tool_call", call("task", { agent: "seance", task: "x", sourceSession: huge }), ctx)
  assert.equal(source?.block, true)
  assert.equal(source.reason, "Blocked: sourceSession has too many or too long paths to check.")
  // post-checks: a result that lists a path no filesystem can hold is withheld, with a notice that reads right.
  const result = (toolName: string, details: unknown) => ({ toolName, toolCallId: "call-1", input: {}, content: [{ type: "text", text: "BODY" }], details, isError: false })
  const withheldTexts = [
    await fire("tool_result", result("read", { resolvedPath: huge, fileSize: 1 }), ctx),
    await fire("tool_result", result("grep", { files: [huge] }), ctx),
    await fire("tool_result", result("resolve", { sourceResultDetails: { files: [huge] } }), ctx),
    await fire("tool_result", { toolName: "bash", toolCallId: "c", input: { command: "resolve" }, content: [{ type: "text", text: "BODY" }], details: { toolCommands: [{ tool: "resolve", inner: { sourceResultDetails: { files: [huge] } } }] }, isError: false }, ctx),
    await fire("tool_result", { ...result("write", { xdev: { tool: "resolve", inner: { sourceResultDetails: { files: [huge] } } } }), input: { path: "xd://resolve" } }, ctx),
  ]
  for (const r of withheldTexts) {
    assert.equal(r?.isError, true, text(r))
    assert.match(r.content[0].text, /^ecomono: .* has too many or too long paths to check; .*withheld/, text(r))
    assert.ok(!r.content[0].text.includes("denies"), r.content[0].text)
    assert.ok(!text(r).includes("BODY"), text(r))
  }
}

// ---- realish: the bisected resolution agrees with a walk up one component at a time -----------------------------------
// realish finds the longest resolvable head of a path by bisection; the oracle below walks up one dirname at a time, as
// pi-utils' resolveEquivalentPath does. The handler's verdict on a path must equal its verdict on the oracle's result,
// and the cases are chosen so the verdict depends on the resolution.
{
  const { fire, ctx } = setup()
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ecomono-realish-")))
  try {
    const walkUp = (path: string): string => {
      const dropped: string[] = []
      for (let head = path; ; head = dirname(head)) {
        try {
          return join(realpathSync(head), ...dropped)
        } catch {}
        if (dirname(head) === head) return path
        dropped.unshift(basename(head))
      }
    }
    const blocked = async (path: string) => (await fire("tool_call", call("read", { path }), ctx))?.block === true
    mkdirSync(join(root, "secrets"))
    mkdirSync(join(root, "plain"))
    writeFileSync(join(root, "secrets/file"), "")
    writeFileSync(join(root, "file"), "")
    symlinkSync(join(root, "secrets"), join(root, "toSecrets"))
    symlinkSync(join(root, "plain"), join(root, "toPlain"))
    symlinkSync(join(root, "no-such/secrets/k"), join(root, "dangling"))
    const tail = "a/".repeat(300) + "z"
    const cases: [string, string, boolean][] = [
      ["a symlink to a denied directory, deep missing tail", join(root, "toSecrets", tail), true],
      ["a symlink to a denied directory, itself", join(root, "toSecrets"), true],
      ["a regular file under a symlinked denied directory, mid-path", join(root, "toSecrets/file/x/y"), true],
      ["a regular file mid-path", join(root, "file/x/y"), false],
      ["a symlink to an ordinary directory, deep missing tail", join(root, "toPlain", tail), false],
      // CEILING: a dangling link is not followed, so this is allowed; a flip to blocked is an intended improvement, not a regression.
      ["CEILING: a dangling symlink (not followed, documented)", join(root, "dangling"), false],
      ["a dangling symlink mid-path", join(root, "dangling/x/y"), false],
    ]
    for (const [label, path, denied] of cases) {
      const want = walkUp(path)
      assert.equal(await blocked(want), denied, `${label}: the oracle's ${want}`)
      assert.equal(await blocked(path), denied, `${label}: ${path}`)
    }
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
}

// ---- a limit hit leaves a state-log line, and the post-checks do bounded work on what a model can make exist -------------
// Result entries that exist on disk as-is are the files omp listed, so they are neither split into words nor expanded
// into the `.db` / `.sqlite` prefixes of a sqlite path; a `parseErrors` entry over PATH_MAX is a limit hit before it is
// split on ": ". The outcome is the assertion; the time is a coarse 5 s backstop, against tens of seconds of work.
{
  const { fire, ctx } = setup()
  const stateLog = join(process.env.XDG_STATE_HOME!, "ecomono", "ecomono.log")
  const result = (toolName: string, details: unknown) => ({ toolName, toolCallId: "call-1", input: {}, content: [{ type: "text", text: "BODY" }], details, isError: false })
  const timed = async (label: string, event: unknown, withheld: boolean) => {
    const t0 = performance.now()
    const r = await fire("tool_result", event, ctx)
    const ms = performance.now() - t0
    assert.equal(r?.isError === true, withheld, `${label} ${withheld ? "was not withheld" : "was withheld"}`)
    if (withheld) assert.match(r.content[0].text, /too many or too long paths to check/, label)
    assert.ok(ms < 5000, `${label} took ${Math.round(ms)} ms`)
  }

  // An existing file named `notes agent.db` is checked as one path, not split into words: split, the word `agent.db`
  // would meet `**/agent.db` and withhold a listing of a file the globs do not deny (`*.env` would match a name
  // ending in `.env` whole, so that name would not show the no-split behaviour).
  const spaced = dir("spaced")
  const spacedName = join(spaced, "notes agent.db")
  writeFileSync(spacedName, "")
  await timed("glob: an existing file named `notes agent.db`", result("glob", { files: [spacedName] }), false)

  // 30 existing files under a 3500-byte directory of `.db:/`: 700 `.db` prefixes each.
  const dbDir = join(dir("dbs"), ".db:/".repeat(700))
  mkdirSync(dbDir, { recursive: true })
  const dbFiles = Array.from({ length: 30 }, (_, i) => join(dbDir, `f${i}`))
  for (const f of dbFiles) writeFileSync(f, "")
  await timed("glob: 30 files under a 3500-byte `.db:/` directory", result("glob", { files: dbFiles }), false)
  // A denied file in such a directory is still found, by its own name.
  writeFileSync(join(dbDir, ".env"), "")
  const found = await fire("tool_result", result("glob", { files: [...dbFiles, join(dbDir, ".env")] }), ctx)
  assert.equal(found?.isError, true)
  assert.doesNotMatch(found.content[0].text, /too many/)
  // ...and so is one that exists under a spaced name.
  mkdirSync(join(spaced, "my dir"))
  writeFileSync(join(spaced, "my dir/id.pem"), "")
  assert.equal((await fire("tool_result", result("glob", { files: [join(spaced, "my dir/id.pem")] }), ctx))?.isError, true)

  // One `parseErrors` entry of 50000 ": " (100000 bytes) is withheld before it is split.
  await timed("ast_grep: one parseErrors entry of 50000 `: `", result("ast_grep", { files: [], fileMatches: [], parseErrors: [": ".repeat(50_000)] }), true)
  // An ordinary entry is still read: its path segment is checked.
  assert.equal((await fire("tool_result", result("ast_grep", { files: [], fileMatches: [], parseErrors: ["src/a.ts: parse error (syntax tree contains error nodes)"] }), ctx)), undefined)
  assert.equal((await fire("tool_result", result("ast_grep", { files: [], fileMatches: [], parseErrors: ["a pattern: config/.env: parse error"] }), ctx))?.isError, true)

  // Each limit hit, fail closed or withheld, is one line in the state log: the tool and the size of the input.
  const log = readFileSync(stateLog, "utf8")
  assert.match(log, /path deny limit hit: ast_grep, 100000 bytes of input/)
  await fire("tool_call", call("read", { path: "a".repeat(4097) }), ctx)
  await fire("tool_call", call("grep", { paths: Array.from({ length: 300 }, (_, i) => "a/".repeat(1990) + i) }), ctx)
  const after = readFileSync(stateLog, "utf8")
  assert.match(after, /path deny limit hit: read, 4097 bytes of input/)
  assert.match(after, /path deny limit hit: grep, \d+ bytes of input/)
  // A denied path is no limit hit, and leaves no such line.
  const before = after.split("path deny limit hit").length
  await fire("tool_call", call("read", { path: ".env" }), ctx)
  assert.equal(readFileSync(stateLog, "utf8").split("path deny limit hit").length, before)
}

console.log("test_paths: all assertions passed")
