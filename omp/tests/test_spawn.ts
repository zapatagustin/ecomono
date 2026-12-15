// Subagent tier routing, the memory write guard and the skill-registry refresh of the omp extension, driven
// through fake-pi. Plain assert script. No real LLM, no real registry run: pi.exec is a stub.
import { OMP_TESTED, dir, makeCtx, makePi, tick, withEnv } from "./fake-pi.ts"
import assert from "node:assert/strict"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { REPO, TIER_ROLE, ecomono } from "../extensions/ecomono/index.ts"

// A main session_start checks $HOME/.claude/skills/ecomono-sdd-shared (the extension reads process.env.HOME per
// call), so the file runs under a temp HOME that has it: the real home is never consulted and the machine cannot
// change a result. The blocks that test the check itself swap HOME again with withEnv. Restored at the end.
const hostHome = process.env.HOME
const fileHome = dir("home")
mkdirSync(join(fileHome, ".claude/skills/ecomono-sdd-shared"), { recursive: true })
process.env.HOME = fileHome
// The same session_start warns when jq is not on PATH, so the file also runs with a stub jq first on PATH: the
// host's jq (or its absence) cannot change a result either. The block that tests the jq warning empties PATH itself.
// The stub is never run; Bun.which only needs an executable file of that name. Restored at the end.
const hostPath = process.env.PATH
const stubBin = dir("bin")
writeFileSync(join(stubBin, "jq"), "#!/bin/sh\nexit 0\n", { mode: 0o755 })
process.env.PATH = `${stubBin}:${hostPath ?? ""}`

const setup = (over: Record<string, any> = {}, opts: Parameters<typeof makePi>[0] = {}, repo = REPO) => {
  const { pi, fire, calls } = makePi(opts)
  ecomono({ repo })(pi)
  return { fire, calls, ctx: makeCtx(over) }
}
/** A hang in the code under test fails the run instead of freezing it. */
const within = <T>(p: Promise<T>, ms = 2000): Promise<T> =>
  Promise.race([p, new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`still pending after ${ms} ms`)), ms))])

assert.deepEqual({ ...TIER_ROLE }, { haiku: "@smol", sonnet: "@task", opus: "@slow", fable: "@fable" })

// ---- tier routing ---------------------------------------------------------------------------------------------

const spawn = (patterns: unknown, over: Record<string, any> = {}) => ({
  agent: "ecomono-explore",
  invocationKind: "task",
  patterns,
  ...over,
})


{
  // (1) A bare tier word becomes its role, with a note naming both; the case of the word does not matter.
  const { fire, ctx } = setup()
  assert.deepEqual(await fire("before_subagent_spawn", spawn(["sonnet"]), ctx), {
    model: "@task",
    note: "ecomono: sonnet tier -> @task",
  })
  assert.deepEqual(await fire("before_subagent_spawn", spawn(["opus"]), ctx), {
    model: "@slow",
    note: "ecomono: opus tier -> @slow",
  })
  assert.deepEqual(await fire("before_subagent_spawn", spawn(["haiku"]), ctx), {
    model: "@smol",
    note: "ecomono: haiku tier -> @smol",
  })
  assert.deepEqual(await fire("before_subagent_spawn", spawn(["Sonnet"]), ctx), {
    model: "@task",
    note: "ecomono: sonnet tier -> @task",
  })
  assert.deepEqual(await fire("before_subagent_spawn", spawn(["OPUS"]), ctx), {
    model: "@slow",
    note: "ecomono: opus tier -> @slow",
  })
  // An eval agent() spawn follows the same rule.
  assert.equal((await fire("before_subagent_spawn", spawn(["sonnet"], { invocationKind: "eval" }), ctx)).model, "@task")
  // fable maps to a custom role, which omp gives no default: the bare word follows the role, so a consumer who
  // has not bound `fable` still gets the model the word fuzzy-matches.
  assert.deepEqual(await fire("before_subagent_spawn", spawn(["fable"]), ctx), {
    model: ["@fable", "fable"],
    note: "ecomono: fable tier -> @fable",
  })
}

{
  // (2) Silent inheritance: no role, and the one pattern is exactly the main model -> @task, for task and eval.
  const { fire, ctx } = setup()
  const note = "ecomono: no model tier; routed to @task instead of the main model"
  assert.deepEqual(await fire("before_subagent_spawn", spawn(["fakellm/fake-1"]), ctx), { model: "@task", note })
  assert.deepEqual(
    await fire("before_subagent_spawn", spawn(["fakellm/fake-1"], { invocationKind: "eval" }), ctx),
    { model: "@task", note },
  )
  // A role the caller chose is left alone, even when it expands to the main model.
  assert.equal(await fire("before_subagent_spawn", spawn(["fakellm/fake-1"], { modelRole: "task" }), ctx), undefined)
  assert.equal(
    await fire("before_subagent_spawn", spawn(["fakellm/fake-1"], { modelRole: "task", invocationKind: "eval" }), ctx),
    undefined,
  )
}

{
  // (3) Everything else is untouched: an explicit model, two patterns, no patterns, malformed input, no main model.
  const { fire, ctx } = setup()
  assert.equal(await fire("before_subagent_spawn", spawn(["anthropic/claude-x"]), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn(["sonnet", "opus"]), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn(["fakellm/fake-1", "sonnet"]), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn([]), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn(undefined), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn("sonnet"), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn([42]), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn(["constructor"]), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn(["__proto__"]), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", spawn(["sonnet-4"]), ctx), undefined)
  assert.equal(await fire("before_subagent_spawn", {}, ctx), undefined)
  const bare = setup({ model: undefined })
  assert.equal(await bare.fire("before_subagent_spawn", spawn(["fakellm/fake-1"]), bare.ctx), undefined)
  assert.deepEqual(bare.calls.failures, [])
}

// ---- memory guard (the real claude/agents) --------------------------------------------------------------------

const SAVE = "mcp__ecomono_memory_mem_save"
const SEARCH = "mcp__ecomono_memory_mem_search"
const mem = (toolName: string) => ({ toolName, toolCallId: "call-1", input: { title: "t", content: "c" } })
const sub = (name: string) => ({ agent: { kind: "sub", id: `0-${name}`, name, depth: 0, parentId: "Main" } })

{
  const { fire, calls } = setup()
  const ctx = (name: string) => makeCtx(sub(name))

  // The judges list search and get only: a save is blocked and the reason names the file to change.
  const blocked = await fire("tool_call", mem(SAVE), ctx("ecomono-judge-a"))
  assert.equal(blocked.block, true)
  assert.equal(
    blocked.reason,
    "ecomono-judge-a: memory tool mcp__ecomono-memory__mem_save is not listed in its tools: (claude/agents/ecomono-judge-a.md); report it to the parent instead",
  )
  // A read the agent does not list is refused in the same words: the reason is about the list, not about writing.
  const read = await fire("tool_call", mem("mcp__ecomono_memory_mem_context"), ctx("ecomono-judge-a"))
  assert.equal(read.block, true)
  assert.ok(read.reason.includes("memory tool mcp__ecomono-memory__mem_context is not listed in its tools:"), read.reason)
  assert.ok(!/write/.test(read.reason), read.reason)
  assert.equal(await fire("tool_call", mem(SEARCH), ctx("ecomono-judge-a")), undefined)
  assert.equal(await fire("tool_call", mem("mcp__ecomono_memory_mem_get_observation"), ctx("ecomono-judge-a")), undefined)
  assert.equal((await fire("tool_call", mem("mcp__ecomono_memory_mem_update"), ctx("ecomono-judge-b"))).block, true)

  // An agent with no memory tool at all is blocked on every one of them.
  assert.equal((await fire("tool_call", mem(SAVE), ctx("ecomono-explore"))).block, true)
  assert.equal((await fire("tool_call", mem(SEARCH), ctx("ecomono-explore"))).block, true)

  // An agent that lists mem_save may call it; the tools it does not list stay blocked.
  assert.equal(await fire("tool_call", mem(SAVE), ctx("ecomono-sdd-apply")), undefined)
  assert.equal(await fire("tool_call", mem("mcp__ecomono_memory_mem_judge"), ctx("ecomono-sdd-apply")), undefined)
  assert.equal((await fire("tool_call", mem("mcp__ecomono_memory_mem_delete"), ctx("ecomono-sdd-apply"))).block, true)

  // The main agent is never guarded, even under the name of a restricted agent's file.
  assert.equal(await fire("tool_call", mem(SAVE), makeCtx()), undefined)
  assert.equal(
    await fire("tool_call", mem(SAVE), makeCtx({ agent: { kind: "main", id: "Main", name: "ecomono-explore" } })),
    undefined,
  )
  // A subagent with no agent file (omp's bundled `task`, a /tan clone named `sub`) passes, silently: a missing
  // file is the normal case, not a warning.
  assert.equal(await fire("tool_call", mem(SAVE), ctx("task")), undefined)
  assert.equal(await fire("tool_call", mem(SAVE), ctx("sub")), undefined)
  assert.deepEqual(calls.warn, [])
  // Other tools are not this branch's business, not even from a restricted agent.
  assert.equal(await fire("tool_call", { toolName: "mcp__context7_query-docs", input: {} }, ctx("ecomono-explore")), undefined)
  assert.equal(await fire("tool_call", { toolName: "todo_write", input: {} }, ctx("ecomono-explore")), undefined)
  // Malformed events and contexts: undefined, never a throw (a throw would fail the call closed).
  assert.equal(await fire("tool_call", { toolName: SAVE }, ctx("ecomono-judge-a")), undefined)
  assert.equal(await fire("tool_call", mem(SAVE), makeCtx({ agent: undefined })), undefined)
  assert.equal(await fire("tool_call", mem(SAVE), makeCtx({ agent: { kind: "sub" } })), undefined)
  assert.equal(await fire("tool_call", mem(SAVE), makeCtx({ agent: { kind: "sub", name: 7 } })), undefined)
  assert.deepEqual(calls.failures, [])
}

{
  // A name that is not [a-z0-9-]+ never joins a path: with a decoy that would block if it were read, `../x`
  // resolves to <repo>/claude/x.md, outside claude/agents.
  const repo = dir("repo")
  mkdirSync(join(repo, "claude/agents"), { recursive: true })
  writeFileSync(join(repo, "claude/x.md"), "---\nname: x\ntools: Read\n---\n")
  writeFileSync(join(repo, "claude/agents/x.md"), "---\nname: x\ntools: Read\n---\n")
  const { fire, calls } = setup({}, {}, repo)
  for (const name of ["../x", "..", "x/../x", "X", "a b", "", "x.md"]) {
    assert.equal(await fire("tool_call", mem(SAVE), makeCtx(sub(name))), undefined, `name ${JSON.stringify(name)}`)
  }
  // The control: the same file read by its proper name does block, so the decoy is a real one.
  assert.equal((await fire("tool_call", mem(SAVE), makeCtx(sub("x")))).block, true)
  assert.deepEqual(calls.failures, [])
}

{
  // Frontmatter parsing, as omp parses it: only the block between a leading `---` and the next `\n---` counts, it is
  // YAML (Bun.YAML), `tools:` is a list or a comma-separated string whose entries are trimmed, and only the memory
  // entries are kept. A file without a `tools:` (or with a null one) inherits every tool (Claude), so it is not
  // restricted; any other value restricts to nothing, as omp does. The verdict is cached per name.
  const repo = dir("repo")
  const agents = join(repo, "claude/agents")
  mkdirSync(agents, { recursive: true })
  const agent = (name: string, text: string) => writeFileSync(join(agents, `${name}.md`), text)
  agent("lister", "---\nname: lister\ntools:  Read ,mcp__ecomono-memory__mem_search,  mcp__ecomono-memory__mem_save ,Bash\n---\nbody\n")
  agent("crlf", "---\r\nname: crlf\r\ntools: mcp__ecomono-memory__mem_save\r\n---\r\n")
  agent("bodytools", "---\nname: bodytools\ntools: Read\n---\ntools: mcp__ecomono-memory__mem_save\n")
  agent("notools", "---\nname: notools\ndescription: d\n---\n")
  agent("bodyonly", "---\nname: bodyonly\n---\ntools: mcp__ecomono-memory__mem_search\n")
  agent("nofront", "tools: Read\n")
  agent("unclosed", "---\ntools: Read\n")
  agent("othermcp", "---\nname: othermcp\ntools: mcp__context7__query-docs, mcp__ecomono-memory-x__mem_save, mcp__ecomono_memory__mem_save\n---\n")
  // The YAML spellings omp accepts, which a line scan would miss or misread.
  agent("yamllist", "---\nname: yamllist\ntools:\n  - Read\n  - mcp__ecomono-memory__mem_save\n---\n")
  agent("flowlist", "---\nname: flowlist\ntools: [Read, mcp__ecomono-memory__mem_search]\n---\n")
  agent("quoted", '---\nname: quoted\ntools: "Read, mcp__ecomono-memory__mem_save"\n---\n')
  agent("folded", "---\nname: folded\ndescription: >\n  tools: mcp__ecomono-memory__mem_save\ntools: Read\n---\n")
  agent("nulltools", "---\nname: nulltools\ntools:\n---\n")
  agent("numtools", "---\nname: numtools\ntools: 5\n---\n")
  agent("indented", "---\nname: indented\nmeta:\n  tools: Read\n---\n")
  const { fire, calls } = setup({}, {}, repo)
  const call = (name: string, tool = SAVE) => fire("tool_call", mem(tool), makeCtx(sub(name)))

  assert.equal(await call("lister"), undefined)
  assert.equal(await call("lister", SEARCH), undefined)
  assert.equal((await call("lister", "mcp__ecomono_memory_mem_judge")).block, true)
  assert.equal(await call("crlf"), undefined)
  assert.equal((await call("bodytools")).block, true, "a tools: line in the body is not the frontmatter's")
  assert.equal(await call("notools"), undefined)
  assert.equal(await call("bodyonly"), undefined, "a frontmatter without tools: is not restricted by a tools: line below it")
  assert.equal(await call("nofront"), undefined)
  assert.equal(await call("unclosed"), undefined)
  assert.equal((await call("othermcp")).block, true, "only mcp__ecomono-memory__ entries count")
  assert.equal(await call("yamllist"), undefined, "a YAML block list is a list")
  assert.equal((await call("yamllist", SEARCH)).block, true)
  assert.equal(await call("flowlist", SEARCH), undefined, "a YAML flow list is a list")
  assert.equal((await call("flowlist")).block, true)
  assert.equal(await call("quoted"), undefined, "a quoted string is comma-split like a plain one")
  assert.equal((await call("folded")).block, true, "a tools: line inside a folded description is not the key")
  assert.equal(await call("nulltools"), undefined, "a null tools: inherits every tool")
  assert.equal((await call("numtools")).block, true, "a malformed tools: restricts to nothing, as omp makes it")
  assert.equal(await call("indented"), undefined, "a nested tools: key is not the agent's")

  // Cached: the file is read once per name, so an edit mid-session does not change the verdict.
  agent("lister", "---\nname: lister\ntools: Read\n---\n")
  assert.equal(await call("lister"), undefined)
  assert.deepEqual(calls.failures, [])
  assert.deepEqual(calls.warn, [])
}

{
  // A file that cannot be read (here: a directory) fails open with one warning, then stays cached.
  const repo = dir("repo")
  mkdirSync(join(repo, "claude/agents/broken.md"), { recursive: true })
  const { fire, calls } = setup({}, {}, repo)
  assert.equal(await fire("tool_call", mem(SAVE), makeCtx(sub("broken"))), undefined)
  assert.equal(await fire("tool_call", mem(SAVE), makeCtx(sub("broken"))), undefined)
  assert.equal(calls.warn.length, 1)
  assert.ok(calls.warn[0].includes("claude/agents/broken.md"))
  assert.deepEqual(calls.failures, [])

  // A frontmatter Bun.YAML rejects is read as omp's fallback reads it, one `key: value` line at a time, so its
  // `tools:` still restricts, with one warning (test_contract.ts check (e) keeps the real agents parseable).
  writeFileSync(join(repo, "claude/agents/badyaml.md"), "---\nname: [unclosed\ntools: Read\n---\n")
  assert.equal((await fire("tool_call", mem(SAVE), makeCtx(sub("badyaml")))).block, true)
  assert.equal(calls.warn.length, 2)
  assert.ok(calls.warn[1].includes("claude/agents/badyaml.md frontmatter is not valid YAML"), calls.warn[1])
  writeFileSync(join(repo, "claude/agents/badlist.md"), "---\nname: [unclosed\ntools: [Read, mcp__ecomono-memory__mem_save]\n---\n")
  assert.equal(await fire("tool_call", mem(SAVE), makeCtx(sub("badlist"))), undefined, "a flow list on the line is a list")
  assert.equal((await fire("tool_call", mem(SEARCH), makeCtx(sub("badlist")))).block, true)
  writeFileSync(join(repo, "claude/agents/badnone.md"), "---\nname: [unclosed\ndescription: d\n---\n")
  assert.equal(await fire("tool_call", mem(SAVE), makeCtx(sub("badnone"))), undefined, "no tools: line, no restriction")
  writeFileSync(join(repo, "claude/agents/badempty.md"), "---\nname: [unclosed\ntools:\n---\n")
  assert.equal((await fire("tool_call", mem(SAVE), makeCtx(sub("badempty")))).block, true, "an empty tools: on the line restricts, as omp reads it")
}

{
  // A throw inside the spawn handler (here a model whose provider getter throws) leaves the spawn alone and is
  // logged; the handler never reaches omp as a failure.
  const { fire, calls } = setup()
  const model = {
    id: "fake-1",
    get provider(): string {
      throw new Error("provider gone")
    },
  }
  assert.equal(await fire("before_subagent_spawn", spawn(["x/y"]), makeCtx({ model })), undefined)
  assert.ok(calls.warn.some((l) => l.includes("handler failed") && l.includes("provider gone")), calls.warn.join("\n"))
  assert.deepEqual(calls.failures, [])
}

// ---- skill registry refresh ------------------------------------------------------------------------------------

const REGISTRY = join(REPO, "claude/hooks/ecomono-skill-registry.js")
const never = () => new Promise(() => {})

{
  // session_start, main: one exec of the generator, whose promise never resolves; the handler still resolves.
  const cwd = dir("project")
  const { fire, calls } = setup({ cwd }, { exec: never })
  await within(fire("session_start", { reason: "start" }, makeCtx({ cwd })))
  assert.equal(calls.exec.length, 1)
  assert.deepEqual(calls.exec[0][0], "node")
  assert.deepEqual(calls.exec[0][1], [REGISTRY, "--quiet", "--cwd", cwd])
  assert.deepEqual(calls.exec[0][2], { cwd, timeout: 30_000 })
}

{
  // session_start, sub: nothing. Neither does a before_agent_start from a subagent.
  const { fire, calls } = setup({}, { exec: never })
  await within(fire("session_start", { reason: "start" }, makeCtx(sub("ecomono-explore"))))
  await within(fire("before_agent_start", { reason: "prompt", prompt: "x" }, makeCtx(sub("ecomono-explore"))))
  assert.equal(calls.exec.length, 0)
}

{
  // before_agent_start: a prompt refreshes (every time), a revive does not, and the handler returns nothing.
  const cwd = dir("project")
  const { fire, calls } = setup({}, { exec: never })
  const ctx = makeCtx({ cwd })
  assert.equal(await within(fire("before_agent_start", { reason: "prompt", prompt: "a" }, ctx)), undefined)
  assert.equal(calls.exec.length, 1)
  assert.deepEqual(calls.exec[0][1], [REGISTRY, "--quiet", "--cwd", cwd])
  assert.equal(await within(fire("before_agent_start", { reason: "prompt", prompt: "b" }, ctx)), undefined)
  assert.equal(calls.exec.length, 2)
  assert.equal(await within(fire("before_agent_start", { reason: "revive", prompt: "" }, ctx)), undefined)
  assert.equal(await within(fire("before_agent_start", {}, ctx)), undefined)
  assert.equal(calls.exec.length, 2)
}

{
  // An exec that rejects, or throws on the spot, leaves no unhandled rejection and fails nothing.
  const seen: unknown[] = []
  const onUnhandled = (reason: unknown) => void seen.push(reason)
  process.on("unhandledRejection", onUnhandled)
  try {
    const rejecting = setup({}, { exec: () => Promise.reject(new Error("exec rejected")) })
    await within(rejecting.fire("session_start", { reason: "start" }, rejecting.ctx))
    await within(rejecting.fire("before_agent_start", { reason: "prompt", prompt: "x" }, rejecting.ctx))
    assert.equal(rejecting.calls.exec.length, 2)
    assert.deepEqual(rejecting.calls.failures, [])
    // Logged, once per session although it runs on every prompt.
    await tick()
    const refreshWarns = (c: typeof rejecting.calls) => c.warn.filter((l) => l.includes("skill registry not refreshed"))
    assert.equal(refreshWarns(rejecting.calls).length, 1)
    assert.ok(refreshWarns(rejecting.calls)[0].includes("exec rejected"))

    // No node on PATH: pi.exec rejects with ENOENT, named as such.
    const enoent = setup({}, { exec: () => Promise.reject(Object.assign(new Error("spawn node ENOENT"), { code: "ENOENT" })) })
    await within(enoent.fire("before_agent_start", { reason: "prompt", prompt: "x" }, enoent.ctx))
    await tick()
    assert.deepEqual(refreshWarns(enoent.calls), ["ecomono: skill registry not refreshed: node not on PATH"])

    // A timeout or a crash resolves instead of rejecting; both are failures too. Exit 0 is silent.
    for (const [result, want] of [
      [{ stdout: "", stderr: "", code: -1, killed: true }, "timed out"],
      [{ stdout: "", stderr: "boom", code: 1, killed: false }, "exited with 1"],
    ] as const) {
      const t = setup({}, { exec: () => result })
      await within(t.fire("before_agent_start", { reason: "prompt", prompt: "x" }, t.ctx))
      await tick()
      assert.equal(refreshWarns(t.calls).length, 1, want)
      assert.ok(refreshWarns(t.calls)[0].includes(want), refreshWarns(t.calls)[0])
    }
    const ok = setup({}, { exec: () => ({ stdout: "", stderr: "", code: 0, killed: false }) })
    await within(ok.fire("before_agent_start", { reason: "prompt", prompt: "x" }, ok.ctx))
    await tick()
    assert.deepEqual(refreshWarns(ok.calls), [])

    const throwing = setup({}, { exec: () => { throw new Error("exec threw") } })
    assert.equal(await within(throwing.fire("before_agent_start", { reason: "prompt", prompt: "x" }, throwing.ctx)), undefined)
    assert.ok(throwing.calls.warn.some((l) => l.includes("exec threw")), "a synchronous failure is logged by safe()")
    assert.deepEqual(throwing.calls.failures, [])
    await tick()
  } finally {
    process.off("unhandledRejection", onUnhandled)
  }
  assert.deepEqual(seen, [], "no unhandledRejection")
}

// ---- missing ~/.claude/skills tree -------------------------------------------------------------------------------
// The check reads process.env.HOME per call, so pointing it at a temp dir is valid here (the rule against changing
// HOME is about os.homedir(), which Bun does not re-read).

{
  const bare = dir("home")
  const full = dir("home")
  mkdirSync(join(full, ".claude/skills/ecomono-sdd-shared"), { recursive: true })
  await withEnv({ HOME: bare }, async () => {
    // Absent: one notify across two session_start calls, naming the tree and who reads it.
    const a = setup({ hasUI: true })
    await a.fire("session_start", { reason: "start" }, a.ctx)
    await a.fire("session_start", { reason: "start" }, a.ctx)
    assert.equal(a.ctx.recorded.notify.length, 1)
    const [text, level] = a.ctx.recorded.notify[0]
    assert.equal(level, "warning")
    assert.ok(text.includes(join(bare, ".claude/skills/ecomono-sdd-shared")), text)
    assert.ok(text.includes("ecomono-sdd-*") && text.includes("~/.claude/skills"), text)
    assert.deepEqual(a.calls.warn, [])
    assert.equal(a.calls.exec.length, 2, "the refresh is not tied to the warning")

    // Headless: the same once-only warning goes to the logger.
    const h = setup()
    await h.fire("session_start", { reason: "start" }, h.ctx)
    await h.fire("session_start", { reason: "start" }, h.ctx)
    assert.equal(h.ctx.recorded.notify.length, 0)
    assert.equal(h.calls.warn.length, 1)
    assert.ok(h.calls.warn[0].includes("ecomono-sdd-shared"))

    // A subagent never warns.
    const s = setup({ hasUI: true, ...sub("ecomono-explore") })
    await s.fire("session_start", { reason: "start" }, s.ctx)
    assert.equal(s.ctx.recorded.notify.length, 0)
    assert.deepEqual(s.calls.warn, [])

    // Present: silence, and it is read per call, so the tree appearing mid-session ends the warning.
    process.env.HOME = full
    const p = setup({ hasUI: true })
    await p.fire("session_start", { reason: "start" }, p.ctx)
    assert.equal(p.ctx.recorded.notify.length, 0)
    assert.deepEqual(p.calls.warn, [])

    // A notify that throws is logged, not fatal.
    process.env.HOME = bare
    const t = setup({ hasUI: true })
    t.ctx.ui.notify = () => {
      throw new Error("ui gone")
    }
    await t.fire("session_start", { reason: "start" }, t.ctx)
    assert.ok(t.calls.warn.some((l) => l.includes("ui gone")))
    assert.deepEqual(t.calls.failures, [])
  })
  assert.equal(process.env.HOME, fileHome, "withEnv restored the file's HOME")
}

// ---- jq missing ----------------------------------------------------------------------------------------------------
// Three gate scripts exit 0 with no output without jq, so runHook reports nothing; session_start says it once. PATH is
// read per call, so an empty directory stands in for "jq not installed".

{
  const jqPath = process.env.PATH // the stub jq first, set at the top of the file
  const stateLog = join(process.env.XDG_STATE_HOME!, "ecomono", "ecomono.log")
  // A healthy skills tree must not hide the jq warning: the two checks have separate once-flags.
  const full = dir("home")
  mkdirSync(join(full, ".claude/skills/ecomono-sdd-shared"), { recursive: true })
  await withEnv({ HOME: full, PATH: dir("empty-path") }, async () => {
    const a = setup({ hasUI: true })
    await a.fire("session_start", { reason: "start" }, a.ctx)
    await a.fire("session_start", { reason: "start" }, a.ctx)
    assert.equal(a.ctx.recorded.notify.length, 1, "once per session")
    const [text, level] = a.ctx.recorded.notify[0]
    assert.equal(level, "warning")
    assert.ok(text.includes("jq") && text.includes("secret-path") && text.includes("review") && text.includes("judge"), text)
    assert.ok(readFileSync(stateLog, "utf8").includes(text), "the UI session's warning is in the state log too")

    // Headless: the logger, not the UI. The skills warning (tree absent) still fires on its own flag.
    process.env.HOME = dir("home")
    const h = setup()
    await h.fire("session_start", { reason: "start" }, h.ctx)
    await h.fire("session_start", { reason: "start" }, h.ctx)
    assert.equal(h.ctx.recorded.notify.length, 0)
    assert.equal(h.calls.warn.length, 2)
    assert.ok(h.calls.warn[0].includes("jq is not on PATH"))
    assert.ok(h.calls.warn[1].includes("ecomono-sdd-shared"))

    // A subagent never warns, and jq on PATH is silent.
    const s = setup({ hasUI: true, ...sub("ecomono-explore") })
    await s.fire("session_start", { reason: "start" }, s.ctx)
    assert.equal(s.ctx.recorded.notify.length, 0)
    process.env.PATH = jqPath
    process.env.HOME = full
    const p = setup({ hasUI: true })
    await p.fire("session_start", { reason: "start" }, p.ctx)
    assert.equal(p.ctx.recorded.notify.length, 0)
    assert.deepEqual(p.calls.warn, [])
  })
  assert.equal(process.env.PATH, jqPath, "withEnv restored PATH")
}

// ---- omp version ---------------------------------------------------------------------------------------------------
// A main prompt compares pi.pi.VERSION with the tested version and warns on a mismatch, once per process: the flag is
// module-level, so the mismatch case runs last. It never blocks, and a getter that throws costs the check only.

{
  const stateLog = join(process.env.XDG_STATE_HOME!, "ecomono", "ecomono.log")
  const prompt = { reason: "prompt", prompt: "x" }
  const versioned = (sdk: unknown) => {
    const { pi, fire, calls } = makePi()
    pi.pi = sdk
    ecomono({ repo: REPO })(pi)
    return { pi, fire, calls, ctx: makeCtx({ hasUI: true }) }
  }
  const mismatch = (h: ReturnType<typeof versioned>) =>
    [...h.calls.warn, ...h.ctx.recorded.notify.map(([text]: any[]) => text)].filter((l) => l.includes(", running "))

  // The tested version (fake-pi's default) is silent.
  const same = versioned({ VERSION: OMP_TESTED })
  assert.equal(await same.fire("before_agent_start", prompt, same.ctx), undefined)
  assert.equal(same.ctx.recorded.notify.length, 0)
  assert.deepEqual(same.calls.warn, [])

  // No pi.pi: a shape warning, once, and no version warning. A subagent never checks.
  const none = versioned(undefined)
  await none.fire("before_agent_start", prompt, makeCtx({ hasUI: true, ...sub("ecomono-explore") }))
  assert.deepEqual(none.calls.warn, [])
  await none.fire("before_agent_start", prompt, none.ctx)
  await none.fire("before_agent_start", prompt, none.ctx)
  // An unreadable version is no gate fault: the logger (drift, then its own line) and a line in ecomono.log, once
  // across two prompts. It spends no UI notice and writes no version-check.log, so a later gate fault still notifies.
  const versionLog = join(process.env.XDG_STATE_HOME!, "ecomono", "version-check.log")
  const unreadLines = () => readFileSync(stateLog, "utf8").split("\n").filter((l) => l.includes("omp version not checked"))
  assert.equal(none.calls.warn.length, 2, none.calls.warn.join("\n"))
  assert.ok(none.calls.warn[0].includes("unexpected omp shape, pi.pi.VERSION"), none.calls.warn[0])
  assert.ok(none.calls.warn[1].includes("omp version not checked: pi.pi.VERSION is not a string"), none.calls.warn[1])
  assert.ok(!none.calls.warn.some((l) => l.includes("failing open")), none.calls.warn.join("\n"))
  assert.equal(none.ctx.recorded.notify.length, 0)
  assert.equal(existsSync(versionLog), false, "no extensionFault log")
  assert.equal(unreadLines().length, 1, "one state-log line for two prompts")
  assert.ok(unreadLines()[0].includes("pi.pi.VERSION is not a string"))

  // A throwing getter: logged once across two prompts, and the registry refresh of each prompt still runs.
  const broken = versioned(undefined)
  Object.defineProperty(broken.pi, "pi", { get: () => { throw new Error("no sdk") } })
  assert.equal(await broken.fire("before_agent_start", prompt, broken.ctx), undefined)
  await broken.fire("before_agent_start", prompt, broken.ctx)
  assert.equal(broken.calls.exec.length, 2, "the refresh ran")
  const unread = broken.calls.warn.filter((l) => l.includes("omp version not checked"))
  assert.ok(unread.length === 1 && unread[0].includes("no sdk"), broken.calls.warn.join("\n"))
  assert.ok(!broken.calls.warn.some((l) => l.includes("failing open")), broken.calls.warn.join("\n"))
  assert.equal(broken.ctx.recorded.notify.length, 0)
  assert.equal(existsSync(versionLog), false, "no extensionFault log")
  assert.ok(unreadLines().some((l) => l.includes("no sdk")), "the throw is in the state log too")
  assert.equal(mismatch(broken).length, 0)

  // Another omp: one warning across two prompts and a second factory (a subagent's, or a new session's).
  const a = versioned({ VERSION: "0.0.0-test" })
  const b = versioned({ VERSION: "0.0.0-test" })
  assert.equal(await a.fire("before_agent_start", prompt, a.ctx), undefined)
  await a.fire("before_agent_start", prompt, a.ctx)
  await b.fire("before_agent_start", prompt, b.ctx)
  assert.equal(a.ctx.recorded.notify.length, 1, "once per process")
  assert.equal(mismatch(b).length, 0, "once per process")
  const [text, level] = a.ctx.recorded.notify[0]
  assert.equal(level, "warning")
  assert.ok(text.includes(`tested on omp ${OMP_TESTED}, running 0.0.0-test`) && text.includes("smoke.sh"), text)
  assert.ok(readFileSync(stateLog, "utf8").includes(text), "the warning is in the state log too")
  assert.deepEqual(a.calls.warn, [])
}

// ---- shape drift ---------------------------------------------------------------------------------------------------
// An event or ctx field that is not the shape the tested omp (OMP_TESTED) sends skips the check that reads it. The
// extension still allows, and says so once per kind and session, so a renamed field does not switch a gate off in
// silence.

{
  const drift = (c: ReturnType<typeof makePi>["calls"]) => c.warn.filter((l) => l.includes("unexpected omp shape"))

  // before_subagent_spawn without an array `patterns`: allowed, one warning however many spawns follow.
  const { fire, calls } = setup()
  assert.equal(await fire("before_subagent_spawn", { agent: "ecomono-explore", invocationKind: "task", model: "sonnet" }, makeCtx()), undefined)
  assert.equal(await fire("before_subagent_spawn", { agent: "ecomono-explore", invocationKind: "task" }, makeCtx()), undefined)
  assert.equal(drift(calls).length, 1)
  assert.ok(drift(calls)[0].includes("before_subagent_spawn") && drift(calls)[0].includes("patterns"), drift(calls)[0])
  // A well-formed event that simply is not a tier word stays silent.
  assert.equal(await fire("before_subagent_spawn", spawn(["a/b", "c/d"]), makeCtx()), undefined)
  assert.equal(drift(calls).length, 1)

  // ctx.agent without a kind: the memory guard and the main-session handlers skip, once.
  const noKind = setup()
  const odd = makeCtx({ agent: { id: "x", name: "ecomono-explore" } })
  assert.equal(await noKind.fire("tool_call", mem(SAVE), odd), undefined)
  assert.equal(await noKind.fire("tool_call", mem(SAVE), odd), undefined)
  await noKind.fire("session_start", { reason: "start" }, odd)
  assert.equal(drift(noKind.calls).length, 1)
  assert.ok(drift(noKind.calls)[0].includes("ctx.agent.kind"), drift(noKind.calls)[0])

  // A subagent without a string name: the guard has no file to read, so it skips, once.
  const noName = setup()
  const nameless = makeCtx({ agent: { kind: "sub", id: "x" } })
  assert.equal(await noName.fire("tool_call", mem(SAVE), nameless), undefined)
  assert.equal(await noName.fire("tool_call", mem(SAVE), nameless), undefined)
  assert.equal(drift(noName.calls).length, 1)
  assert.ok(drift(noName.calls)[0].includes("ctx.agent.name"), drift(noName.calls)[0])

  // A healthy session and subagent never warn.
  const ok = setup()
  await ok.fire("session_start", { reason: "start" }, makeCtx())
  await ok.fire("tool_call", mem(SEARCH), makeCtx(sub("ecomono-explore")))
  assert.equal(drift(ok.calls).length, 0)
}

if (hostHome === undefined) delete process.env.HOME
else process.env.HOME = hostHome
if (hostPath === undefined) delete process.env.PATH
else process.env.PATH = hostPath

console.log("test_spawn: all assertions passed")
