/**
 * Tool-registry test — run: bun run test_tools.ts
 * Exercises the shared mem_* handlers directly (no opencode / no MCP runtime).
 */
import { mkdtempSync } from "fs"
import { tmpdir } from "os"
import { join } from "path"
import assert from "assert"

process.env.ECOMONO_DATA_DIR = mkdtempSync(join(tmpdir(), "ecomono-tools-"))
process.env.ECOMONO_LEGACY_DB = join(tmpdir(), "ecomono-no-such-legacy.db")

const { registryByName } = await import("./tools")
const Obs = await import("./observations")
// The default guard is the cwd project, whatever the checkout directory is called.
const P = Obs.currentProject().project
const call = (name: string, args: any = {}) => registryByName[name].handler(args)

// every tool has a name, description, args shape, handler
const { registry } = await import("./tools")
for (const t of registry) {
  assert(t.name.startsWith("mem_"), `tool named ${t.name}`)
  assert(t.description.length > 5, `${t.name} has description`)
  assert(typeof t.handler === "function", `${t.name} has handler`)
  assert(t.args && typeof t.args === "object", `${t.name} has args shape`)
}

const saved = call("mem_save", { title: "Ported engram to bun", content: "native sqlite", type: "architecture", project: P }) as any
assert(saved.id > 0, "mem_save returns id")

const found = call("mem_search", { query: "engram bun", project: P }) as any
assert(found.match_mode === "all" && found.results.length === 1 && found.results[0].id === saved.id, "mem_search finds it")

const got = call("mem_get_observation", { id: saved.id }) as any
assert(got.title === "Ported engram to bun", "mem_get_observation")

assert((call("mem_update", { id: saved.id, expected_project: "*", content: "native bun:sqlite storage" }) as any).updated, "mem_update")
assert((call("mem_search", { query: "storage", project: P }) as any).results.length === 1, "update reindexed")

assert((call("mem_pin", { id: saved.id }) as any).pinned, "mem_pin")
assert((call("mem_unpin", { id: saved.id }) as any).unpinned, "mem_unpin")

// no project argument -> guard defaults to the current project: a row elsewhere is refused
const foreign = call("mem_save", { title: "Foreign row", content: "other project", project: "not-" + P }) as any
const fp = call("mem_pin", { id: foreign.id }) as any
assert(fp.pinned === false && fp.reason === "project mismatch" && fp.row_project === "not-" + P, "mem_pin default guard refuses another project")
Obs.pin(foreign.id, "*")
const fu = call("mem_unpin", { id: foreign.id }) as any
assert(fu.unpinned === false && fu.reason === "project mismatch" && fu.row_project === "not-" + P, "mem_unpin default guard refuses another project")

// --- admission boundary: mem_save/mem_update/mem_save_prompt reject blank fields (engram #767) ---
assert.throws(() => call("mem_save", { title: " \t\n ", content: "x", project: "admissiontools" }),
  /observation title is required/, "mem_save rejects a whitespace-only title")
assert.throws(() => call("mem_update", { id: saved.id, expected_project: "*", title: "" }),
  /observation title is required/, "mem_update rejects an empty title")
assert.throws(() => call("mem_save_prompt", { session_id: "sess-admission", content: "  " }),
  /prompt content is required/, "mem_save_prompt rejects whitespace-only content")

assert((call("mem_timeline", { project: P }) as any).observations.length === 1, "mem_timeline")
// omitted -> current project only; "*" -> every project (same marker as the mem_pin guard)
const tl = (args: any) => (call("mem_timeline", args) as any).observations.map((r: any) => r.id)
assert(tl({ project: "not-" + P }).join() === String(foreign.id), "mem_timeline explicit project still filters")
assert(tl({}).join() === String(saved.id), "mem_timeline default is the current project only")
assert(tl({ project: "*" }).length === 2, 'mem_timeline "*" lists every project')
assert((call("mem_stats", { project: P }) as any).observations === 1, "mem_stats")
assert((call("mem_suggest_topic_key", { title: "Auth Model!" }) as any).topic_key === "auth-model", "mem_suggest_topic_key")

// --- mem_search: uniform { results, match_mode } envelope, auto-fallback only when implicit ---
call("mem_save", { title: "alpha token", content: "first doc", project: "modeproj" })
call("mem_save", { title: "beta token", content: "second doc", project: "modeproj" })

const implicitFallback = call("mem_search", { query: "alpha beta", project: "modeproj" }) as any
assert(implicitFallback.match_mode === "any (fallback)" && implicitFallback.results.length === 2,
  "implicit match_mode auto-falls back to any on zero AND results")

const explicitAll = call("mem_search", { query: "alpha beta", match_mode: "all", project: "modeproj" }) as any
assert(explicitAll.match_mode === "all" && explicitAll.results.length === 0, "explicit match_mode 'all' never falls back")

const explicitAny = call("mem_search", { query: "alpha beta", match_mode: "any", project: "modeproj" }) as any
assert(explicitAny.match_mode === "any" && explicitAny.results.length === 2, "explicit match_mode 'any' reports 'any', not '(fallback)'")

// --- mem_stats scoped through proj(): omitted project defaults to current project, not all projects ---
call("mem_save", { title: "stats scope check current project", content: "x", project: Obs.currentProject().project })
call("mem_save", { title: "stats scope check other project", content: "x", project: "statsprojOther" })
const statsCurrent = call("mem_stats", {}) as any
const statsExplicitCurrent = call("mem_stats", { project: Obs.currentProject().project }) as any
assert(statsCurrent.observations === statsExplicitCurrent.observations,
  "mem_stats with project omitted matches explicit current-project scope (not all projects)")

// --- mem_review scoping through the registry: project omitted returns only current-project items ---
const curReviewObs = call("mem_save", { title: "current project review item", content: "why", type: "manual", project: Obs.currentProject().project }) as any
const otherReviewObs = call("mem_save", { title: "other project review item", content: "why", type: "manual", project: "reviewprojOther" }) as any
Obs.update(curReviewObs.id, { review_after: "2000-01-01 00:00:00" })
Obs.update(otherReviewObs.id, { review_after: "2000-01-01 00:00:00" })
const reviewList = call("mem_review", { action: "list" }) as any[]
assert(reviewList.some((r: any) => r.id === curReviewObs.id), "mem_review list (project omitted) includes the current-project item")
assert(!reviewList.some((r: any) => r.id === otherReviewObs.id), "mem_review list (project omitted) excludes the other-project item")

// --- mem_update review_after: null clears, "" normalizes to null (does not poison), explicit date wins over a simultaneous type change ---
const clearObs = call("mem_save", { title: "review_after clear via mem_update", content: "why", type: "decision", project: "reviewprojClear" }) as any
assert(Obs.getObservation(clearObs.id)!.review_after !== null, "decision starts with a review_after")
call("mem_update", { id: clearObs.id, expected_project: "*", review_after: null })
assert(Obs.getObservation(clearObs.id)!.review_after === null, "mem_update with review_after: null clears it")

const emptyStringObs = call("mem_save", { title: "review_after empty string via mem_update", content: "why", type: "decision", project: "reviewprojClear" }) as any
call("mem_update", { id: emptyStringObs.id, expected_project: "*", review_after: "" })
assert(Obs.getObservation(emptyStringObs.id)!.review_after === null,
  "mem_update with review_after: '' normalizes to null instead of storing an immediately-due empty string")

const dateWinsObs = call("mem_save", { title: "explicit date wins over type change via mem_update", content: "why", type: "manual", project: "reviewprojClear" }) as any
call("mem_update", { id: dateWinsObs.id, expected_project: "*", type: "decision", review_after: "2099-01-01 00:00:00" })
assert(Obs.getObservation(dateWinsObs.id)!.review_after === "2099-01-01 00:00:00",
  "mem_update: explicit review_after wins over a simultaneous type change")

const doc = call("mem_doctor") as any
assert(doc.ok && doc.db_path.endsWith("memory.db") && doc.observations >= 1, "mem_doctor")
assert(doc.integrity === "ok", `mem_doctor probes integrity (got ${doc.integrity})`)

assert((call("mem_delete", { id: saved.id, expected_project: "*" }) as any).deleted, "mem_delete")
assert(call("mem_get_observation", { id: saved.id }) === null, "deleted gone")

// --- session inactivity nudge (engram #178): simulated clock, no real sleeps ---
const { __setClock, __resetNudgeStateForTest } = await import("./tools")
let fakeNow = Date.now()
__setClock(() => fakeNow)
__resetNudgeStateForTest()

assert(!(call("mem_search", { query: "nonexistentxyz" }) as any).nudge, "no nudge right after reset")

for (let i = 0; i < 12; i++) call("mem_search", { query: "nonexistentxyz" })
assert(!(call("mem_context", {}) as any).nudge, "no nudge before 10 minutes elapse, even with 10+ calls")

fakeNow += 11 * 60 * 1000
const nudged = call("mem_search", { query: "nonexistentxyz" }) as any
assert(typeof nudged.nudge === "string" && nudged.nudge.includes("since last mem_save"), "nudge appears past 10min + 10 calls of inactivity")
assert(nudged.results && nudged.match_mode, "nudge is additive: existing envelope fields still present")

const notNudgedAgain = call("mem_context", {}) as any
assert(!notNudgedAgain.nudge, "no nudge twice within the 5-minute cooldown")

fakeNow += 6 * 60 * 1000
assert(typeof (call("mem_search", { query: "nonexistentxyz" }) as any).nudge === "string", "nudge repeats once the cooldown passes while still stale")

call("mem_save", { title: "reset nudge state", project: "nudgeproj" })
assert(!(call("mem_search", { query: "nonexistentxyz" }) as any).nudge, "mem_save resets the nudge counter and timer")

// --- mem_session_summary is stored as an observation mem_context returns ---
const summaryStamp = new Date(fakeNow).toISOString().slice(0, 19).replace("T", " ")
const summary = call("mem_session_summary", { content: "Goal: test\nAccomplished: stuff", project: "nudgeproj" }) as any
assert(typeof summary.id === "number" && typeof summary.sync_id === "string", "mem_session_summary returns { id, sync_id }")
const summaryObs = Obs.getObservation(summary.id)!
assert(summaryObs.type === "session_summary", "session summary is a session_summary observation")
assert(summaryObs.title === `Session summary nudgeproj ${summaryStamp}`, "session summary title carries project and UTC timestamp")
assert(/calls_vs_saves: \d+\/\d+/.test(summaryObs.content), "session summary records the calls-vs-saves ratio")
assert((call("mem_context", { project: "nudgeproj" }) as any).context.includes("Accomplished: stuff"), "mem_context returns the session summary")
assert((call("mem_search", { query: "stuff", project: "nudgeproj" }) as any).results.some((r: any) => r.id === summary.id), "mem_search returns the session summary")
// session_id stays accepted (and is not stored) for older callers; an id with no sessions row still stores.
fakeNow += 1000
const orphan = call("mem_session_summary", { session_id: "no-such-session", content: "Accomplished: orphan", project: "nudgeproj" }) as any
assert((call("mem_context", { project: "nudgeproj" }) as any).context.includes("Accomplished: orphan"), "unknown session_id still stores the summary")
assert(Obs.getObservation(orphan.id)!.title !== summaryObs.title, "two summaries of one project on one day get distinct titles")

// --- missing id / expected_project guard (engram #1575) ---
assert(call("mem_update", { id: 999999, title: "x" }).updated === false, "mem_update on a missing id reports false")
assert(call("mem_delete", { id: 999999 }).deleted === false, "mem_delete on a missing id reports false")
assert(!("reason" in call("mem_update", { id: 999999, title: "x" })), "mem_update on a missing id carries no reason")
assert(!("reason" in call("mem_delete", { id: 999999 })), "mem_delete on a missing id carries no reason")
const own = call("mem_save", { title: "Owned obs", content: "belongs to ownproj", project: "ownproj" }) as any
assert(call("mem_update", { id: own.id, title: "Hijacked", expected_project: "other" }).updated === false, "mem_update with wrong expected_project reports false")
assert(Obs.getObservation(own.id)!.title === "Owned obs", "mismatched mem_update leaves the row unchanged")
assert(call("mem_delete", { id: own.id, expected_project: "other" }).deleted === false, "mem_delete with wrong expected_project reports false")
assert(Obs.getObservation(own.id) !== null, "mismatched mem_delete leaves the row")
assert(call("mem_update", { id: own.id, title: "Renamed", expected_project: "ownproj" }).updated === true, "mem_update with matching expected_project succeeds")
assert(Obs.getObservation(own.id)!.title === "Renamed", "matching mem_update applied")
assert(call("mem_delete", { id: own.id, expected_project: "ownproj" }).deleted === true, "mem_delete with matching expected_project succeeds")

// expected_project defaults to the current project; "*" opts out
const m1 = call("mem_save", { title: "Cwd obs", content: "current project" }) as any
assert(call("mem_update", { id: m1.id, title: "Cwd renamed" }).updated === true, "mem_update same project, no expected_project, succeeds")
assert(call("mem_delete", { id: m1.id }).deleted === true, "mem_delete same project, no expected_project, succeeds")
const f1 = call("mem_save", { title: "Foreign obs", content: "elsewhere", project: "zz-other-project" }) as any
assert(call("mem_update", { id: f1.id, title: "Hijack" }).updated === false, "mem_update other project, no expected_project, fails")
const um = call("mem_update", { id: f1.id, title: "Hijack" }) as any
assert(um.reason === "project mismatch" && um.row_project === "zz-other-project", "mem_update other project reports reason + row_project")
const dm = call("mem_delete", { id: f1.id }) as any
assert(dm.deleted === false && dm.reason === "project mismatch" && dm.row_project === "zz-other-project", "mem_delete other project reports reason + row_project")
assert(Obs.getObservation(f1.id)!.title === "Foreign obs", "default-guarded mem_update leaves the row unchanged")
assert(call("mem_delete", { id: f1.id }).deleted === false, "mem_delete other project, no expected_project, fails")
const noop = call("mem_update", { id: f1.id, expected_project: "*" }) as any
assert(noop.updated === false && !("reason" in noop), "mem_update '*' failing for no fields carries no reason")
const m2 = call("mem_save", { title: "Cwd obs 2", content: "current project" }) as any
const idOnly = call("mem_update", { id: m2.id }) as any
assert(idOnly.updated === false && !("reason" in idOnly), "mem_update with only an id on an own-project row carries no reason")
assert(call("mem_update", { id: f1.id, title: "Cross edit", expected_project: "*" }).updated === true, "mem_update expected_project '*' succeeds cross-project")
assert(call("mem_delete", { id: f1.id, expected_project: "*" }).deleted === true, "mem_delete expected_project '*' succeeds cross-project")

console.log(`✓ tools: ${registry.length} tools, all assertions passed`)
