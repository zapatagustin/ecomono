// omp/extensions/ecomono/banner.ts: cutting through the public surface, and the widget's life in a TUI session.
// Plain assert script, driven through fake-pi. ECOMONO_OMP_BANNER stays unset: with no PNG the pi-tui import
// (which omp resolves, plain Bun does not) is never reached.
import { makeCtx, makePi } from "./fake-pi.ts"
import assert from "node:assert/strict"
import { REPO, ecomono } from "../extensions/ecomono/index.ts"
import { ART, KEY, banner } from "../extensions/ecomono/banner.ts"

delete process.env.ECOMONO_OMP_BANNER

// Colors dropped, so the lines compare as plain text.
const theme = { fg: (_c: string, t: string) => t, bg: (_c: string, t: string) => t, bold: (t: string) => t }
const render = (version: string, cwd: string, cols: number): string[] => banner(version, cwd, theme).render(cols)
// The wordmark is 3 lines, a blank, the version, the cwd, then a blank line.
const [VERSION, CWD] = [4, 5]
const w = (s: string) => Bun.stringWidth(s)

{
  // A wide character counts two columns: the cwd keeps its end and is never cut inside a character, so an odd budget
  // leaves a column empty rather than splitting one.
  const cwd = "/x/日本語"
  assert.equal(render("1", cwd, 20)[CWD], cwd, "fits: kept whole")
  assert.equal(render("1", cwd, 8)[CWD], "…/日本語")
  assert.equal(render("1", cwd, 7)[CWD], "…日本語")
  assert.equal(render("1", cwd, 6)[CWD], "…本語", "an odd budget leaves a column unused")
  for (let cols = 1; cols <= 12; cols++) for (const l of render("1", cwd, cols)) assert.ok(w(l) <= cols, `cols ${cols}: "${l}"`)
}

{
  // A ZWJ cluster is one unit: whatever the width, it is kept whole or dropped whole, from either end.
  const family = "👨‍👩‍👧"
  assert.equal(w(family), 2, "Bun counts the joined cluster as one wide character")
  const version = `ab${family}cd`
  const cwd = `/p${family}q`
  for (let cols = 1; cols <= 12; cols++) {
    const lines = render(version, cwd, cols)
    for (const l of [lines[VERSION]!, lines[CWD]!]) {
      assert.ok(w(l) <= cols, `cols ${cols}: "${l}"`)
      const kept = l.replace("…", "")
      assert.ok(!kept.includes("‍") || kept.includes(family), `cols ${cols}: a cut ZWJ cluster in "${l}"`)
      assert.ok(!/👨(?!‍)|👩(?!‍)|👧/.test(kept.replaceAll(family, "")), `cols ${cols}: part of a cluster in "${l}"`)
    }
  }
}

{
  // The art needs MIN_COLS (89): one column less and only the wordmark block is drawn, at full width.
  const narrow = render("1", "/x", 88)
  assert.equal(narrow.length, 7)
  assert.ok(!narrow.some((l) => l.includes(ART[0]!.trim())), "no art below the minimum")
  const wide = render("1", "/x", 89)
  assert.equal(wide.length, ART.length + 1)
  assert.ok(wide[0]!.startsWith(ART[0]!))
  for (const cols of [89, 120]) for (const l of render("1", "/x", cols)) assert.ok(w(l) <= cols)
  // Nothing fits at zero columns or below: every line is empty rather than throwing.
  for (const cols of [0, -3]) assert.ok(render("1", "/x", cols).every((l) => l === ""))
  // One column: only the ellipsis fits.
  assert.equal(render("1", "/xyz", 1)[CWD], "…")
}

{
  // In a TUI session the widget is registered at session_start and taken down by the first prompt.
  const { pi, fire } = makePi()
  ecomono({ repo: REPO })(pi)
  const tui = makeCtx({ mode: "tui", hasUI: true, cwd: "/work/proj" })
  await fire("session_start", { reason: "start" }, tui)
  const shown = tui.recorded.setWidget.filter((c: any[]) => c[0] === KEY)
  assert.equal(shown.length, 1, "registered once")
  assert.equal(shown[0][2].placement, "aboveEditor")
  const lines = shown[0][1]({ requestRender() {} }, theme).render(100)
  assert.ok(lines.some((l: string) => l.includes("/work/proj")), "the factory draws the cwd")

  await fire("before_agent_start", { reason: "prompt", prompt: "hello" }, tui)
  const calls = tui.recorded.setWidget.filter((c: any[]) => c[0] === KEY)
  assert.equal(calls.length, 2)
  assert.equal(calls[1][1], undefined, "the first prompt removes it")
  await fire("before_agent_start", { reason: "prompt", prompt: "again" }, tui)
  assert.equal(tui.recorded.setWidget.filter((c: any[]) => c[0] === KEY).length, 2, "removed once")

  // Print mode (with or without a UI) and a TUI session without a UI draw none.
  for (const over of [{ mode: "print", hasUI: false }, { mode: "print", hasUI: true }, { mode: "tui", hasUI: false }]) {
    const other = makePi()
    ecomono({ repo: REPO })(other.pi)
    const ctx = makeCtx(over)
    await other.fire("session_start", { reason: "start" }, ctx)
    assert.equal(ctx.recorded.setWidget.length, 0, JSON.stringify(over))
  }
}

console.log("ok   banner")
