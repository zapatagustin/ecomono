# Design

## Goal

Decouple the ecomono agent stack (Claude Code + opencode config) from NixOS so it installs
on any Linux, while keeping NixOS as a first-class consumer. **This repo is the single
source of truth**; the NixOS config imports it as a flake input rather than holding its own
copy.

## Decisions

- **Single source, NixOS consumes.** Content lives here only. `nixos-config` points at
  `inputs.ecomono` — no duplication between the two. **This was documented before it was
  implemented**; see "The migration that made decision 1 true" below.
- **Symlink read-only trees, copy runtime-mutated files.** Config the agents only read
  (agents, skills, commands, hooks, plugins) is symlinked so editing the repo is live.
  `settings.json` is *copied* once and never overwritten — Claude Code rewrites it at
  runtime (theme/model/`/config`), which a read-only symlink would break.
- **`install.sh` targets Arch/Debian/generic Linux; NixOS uses the flake.** The installer
  detects NixOS and refuses, pointing at the flake. Non-destructive and idempotent:
  pre-existing real dirs are backed up to `*.pre-ecomono.bak`.
- **No binaries fetched.** The installer used to pull `gentle-ai` from GitHub releases;
  that dependency is gone (see "Owning the stack"). `node`/`claude`/`opencode` come from
  the OS package manager or upstream installers and the script only checks and hints.
  Memory was once a fetched Go binary (`engram`) too; it is now `ecomono-memory`, built
  from source here.

## Skill topology

**One tree.** `agent-skills/` holds every skill and is mounted at `~/.claude/skills`,
`~/.agents/skills`, and `~/.config/opencode/skills` (symlinked children on non-Nix). On
Nix, only `~/.claude/skills` is a merged store dir (a `runCommand` derivation copies every
skill into one output); `~/.agents/skills` and opencode's `skills` option instead symlink
straight to the flake's own copy of `agent-skills/`, no merge step. See README's Layout
section for the destinations.

It was two trees until the gentle-ai fork. `skills/` held the vendored Spec-Driven
Development family plus `judgment-day`, `branch-pr` and `cognitive-doc-design` — 14 skills
carrying `license: MIT`/`Apache-2.0` and `metadata.author: gentleman-programming`. They were
forked into `agent-skills/` under the `ecomono-` prefix, attribution preserved per file and
in `NOTICE.md`, which also closed a real gap: the repo declared those licences while
shipping neither licence text nor copyright notice.

Forking was safe because nothing recreated them. `gentle-ai sync` and `gentle-ai install`
were invoked nowhere in this repo or its deploy path — the vendored files were committed
once in `e8a444e` and lived as plain git files, so the `<!-- gentle-ai:* -->` markers around
them were already inert.

Every marker is now `<!-- ecomono:* -->`, including the ones wrapping the persona block in
`claude/CLAUDE.md` and `opencode/AGENTS.md`. Those two were the ones that mattered: a
third party's anchor into the repo's most identity-bearing files. They are kept rather than
deleted because `check-persona-drift.sh` uses them to delimit the block it compares.

Renaming the SDD family was also safe. `gentle-ai sdd-status` and `gentle-ai sdd-continue`
were the binary's own CLI subcommands and `sdd-new` a literal token its dispatcher emitted,
so a blanket rename would have broken the integration silently; the slash commands became
`/ecomono-sdd-*` while those strings stayed put. The binary has since been removed
entirely, so the constraint is historical.

The pre-extraction NixOS layout carried yet another tree: `opencode/config/skills`, a separate
compressed copy of 24 of these skills. Compared line by line before dropping it, the compressed
variants hold no rule the shared ones lack — the diff is prose only ("Load only when user
explicitly requests X" against "Load this skill only when the user explicitly asks for X") — and
they had already gone stale, still saying `Artifact Retrieval (Engram Mode)` after the rename.
Two variants of 24 files with nothing keeping them equal is the drift machine this document keeps
running into, so both agents now read one tree.

### The register is written four times

`claude/output-styles/ecomono.md` (59 lines, the active output style),
`agent-skills/ecomono/SKILL.md` (73 lines, on demand), and the `ecomono:persona` blocks in both
`claude/CLAUDE.md` and `opencode/AGENTS.md`. The first two are different axes — cold/deep-dive is
how much warmth and context, lite/full/ultra is how much lexical compression — so they are not
redundant with each other. The two persona blocks are: same content, two agents, nothing keeping
them equal.

The output style used to be a third full copy: it restated the decision tiers, the voice bullets
and the ladder in Spanish, about 8 KB of its 11 KB, and the main thread paid for it on every turn
next to the persona block that says the same. Every surface that loads the style also loads a
persona block (`CLAUDE.md` on Claude Code, `RULES.md` on omp), so the style now carries only what
the block does not say: the cold/deep-dive wording, the before/after example, the exact-terms and
persona-scope elaborations, and the build and mentor clauses with no counterpart. It keeps its
`## Comportamiento mentor` heading because `omp/tests/smoke.sh` uses it to prove `PERSONALITY.md`
reached the prompt (on omp 19 a print run and every subagent get no personality block, `sdk.ts:5062`, so the smoke only checks that
`PERSONALITY.md` is linked and carries the heading). Ceiling: no check ties the style to the block, so a rule added to the style
alone is invisible to opencode, which never loads it.

They had already diverged. `opencode/AGENTS.md` was missing the entire "default cold, deep-dive
only on request" rule, so on opencode the register's own default did not exist. A missing rule
reads exactly like a rule being followed, which is why it went unnoticed. Fixed, and the other
three differences turn out to be deliberate: opencode has no `Skill` tool, so its skill-loading
section names a read mechanism instead.

Deduplicating is not available — the persona block has no
source file in this repo. So the fix is detection, not merging: `check-persona-drift.sh` compares
the two blocks as sets of lines (order-independent, since a sync may reorder) and fails on any
difference not listed in it as deliberate. It also fails when a listed difference *disappears*,
which is what catches a sync clobbering a local fix on the install shapes where that happens.
Verified by re-deleting the rule and confirming the check goes red.

### Harness-shipped skills

The skills Anthropic ships with the harness (`simplify`, `review`, `update-config`, `dataviz`,
`claude-api`, …) have **no body on disk**. Searched at claude-code 2.1.220: `~/.claude`,
`~/.claude/plugins`, `~/.claude/cache`, and the entire nix store path of the package — zero
matches for any of their names. Only third-party plugins (`superpowers`, `ponytail`, `caveman`)
keep `SKILL.md` files locally.

Porting them into this repo is therefore not an option: there is no tree to symlink and nothing
to version. It is also unnecessary — they arrive with `claude`, which every install already
requires. The only real question is which ones to *use*.

**Overlaps go to the ecomono skill.** Three shipped skills cover a job an ecomono skill already
owns, and the triggers collide outright: `ecomono-review`'s own description claims "review this
PR" and `/review` — exactly what the shipped `review` skill claims. Which one the harness matches
is arbitrary, and `## Contextual Skill Loading` calls invoking a matched skill "a blocking
requirement", so the collision resolves by luck. Same failure mode as skill weight, so the same
mechanism: `claude/hooks/heavy-skill-gate.sh` now carries a second list and denies with a
redirect.

| Shipped | Redirected to |
|---|---|
| `simplify` | `ecomono-cut` (diff), `ecomono-audit` (whole repo) |
| `review` | `ecomono-review` (comment format), `ecomono-judgment` (dual adversarial review) |
| `security-review` | the `ecomono-r1-risk` agent (R1), via `Agent` |

The hook is already registered on `Skill`, so `settings.template.json` is unchanged.
`claude/hooks/test-heavy-skill-gate.sh` asserts each route, that ungated and ecomono skills pass,
and both fail-open paths.

The redirect initially lost one capability — `simplify` *applies* its fixes and `ecomono-cut` only
reported. `ecomono-cut` now has an `## Apply` section, still report-first: it applies only findings
already in the report, one edit per finding, greps callers before any `delete:` or `yagni:`, and
refuses to auto-apply cuts touching a trust boundary, data-loss-preventing error handling,
security, or accessibility. The report stays the audit trail.

**Most gaps are not worth closing.** Shipped skills with no ecomono equivalent:

| Shipped | Verdict |
|---|---|
| `update-config` | Use it. Encodes the `settings.json` and hook schema, which moves every harness release; a copy here would drift. |
| `loop`, `schedule` | Use them. Thin wrappers over `ScheduleWakeup` / `CronCreate` — nothing to reimplement. |
| `run`, `keybindings-help`, `fewer-permission-prompts` | Use them. Harness utilities with no ecomono opinion to add. |
| `dataviz`, `artifact-design`, `artifact-capabilities` | Ignore. Artifacts are not part of this workflow (`dataviz` measured 3,950 tok, noise). |
| `claude-api` | Gated, delegate. An ecomono copy would carry pricing tables that go stale. |
| `init` | **Build ours.** It writes a `CLAUDE.md` documenting a codebase; `ecomono-sdd-init` bootstraps SDD persistence, a different job. An ecomono version would emit a compressed `CLAUDE.md` rather than prose. The only candidate on this list. |

## Context economics & model routing

An earlier draft of this section proposed routing the main loop to Haiku and claimed ~90%
savings. The prices and the cost model were both wrong. Everything below is measured on this
machine: 80 real session transcripts (9,692 assistant messages, 1.55B cache-read tokens) plus a
controlled A/B of 16 headless sessions over 4 fixed tasks.

### Where the cost actually is

```
cost composition (opus prices)   cache_read 50%   cache_write 31%   output 18%
context re-read per message      ~160k tokens average
sessions <=5 messages            24% of sessions    0.3% of spend
sessions >40 messages            51% of sessions   97.1% of spend
```

The API is stateless: the whole prefix is resent every turn. A context injection is therefore
paid on every *later* turn — its cost is `size x turns_remaining x price`, not a one-time
charge. 81% of spend is that prefix. Optimising cheap turns targets 0.3% of the bill; long
sessions carrying large contexts are the other 97%.

### Model tier is 5x, not 60x

| Model | input $/M | output $/M |
|---|---|---|
| Claude Opus 5 | 5.00 | 25.00 |
| Claude Sonnet 5 | 3.00 (2.00 intro to 2026-08-31) | 15.00 (10.00 intro) |
| Claude Haiku 4.5 | 1.00 | 5.00 |

Measured Opus→Haiku ratio, triangulated three ways: 5.0x predicted from the prefix, **4.97x**
across the 80 transcripts, **5.14x** in the controlled A/B. The earlier 60:1 figure came from
Claude Haiku 3 pricing, retired.

Sub-agent model assignment already exists — every agent in `claude/agents/` carries a `model:`
field. Agents *without* one inherit the parent's model: measured, a delegation from a Haiku main
loop ran the built-in `Explore` agent on Haiku, silently collapsing the tier plan.

The same inheritance runs the other way and costs more. From an Opus main loop, a delegation to
the built-in `Explore` agent runs file search on Opus, because a built-in type has no frontmatter
to put the field in. Three separate things have to hold for that not to happen, and none do: the
delegation rule in `claude/CLAUDE.md` names an agent but no model; the `default | sonnet` row that
would cover it lives in `agent-skills/ecomono-sdd-shared/sdd-orchestrator.md`, which the same file states is *not*
loaded every turn — so for any non-SDD delegation the default is unreachable at the moment it is
needed; and a default defined in a lazily-loaded file is not a default. By contrast
`opencode/opencode.json` sets `model` explicitly on every one of its ~18 subagents plus a global
default, and does not have this bug.

Enforcement is `claude/hooks/agent-model-gate.sh`, a `PreToolUse` gate on the `Agent` tool,
registered in `settings.template.json` next to the existing entries. Payload verified first at
claude-code 2.1.220 with a capture hook registered through `claude -p --settings`, two runs:

```
tool_name                  "Agent"      (matcher "Agent" fires)
tool_input keys            description, model, prompt, subagent_type
model passed explicitly    .tool_input.model = "haiku"
model omitted              .tool_input.model absent
```

So the omission is detectable. The gate must **not** deny every omission. Frontmatter wins when
the parameter is absent, so every project agent is already correct and denying them would break
working delegations; only the six built-in types have no file to carry the field — `Explore`,
`Plan`, `general-purpose`, `claude`, `claude-code-guide`, `statusline-setup`. Three further
boundaries: an absent `subagent_type` means `general-purpose`, so it is gated; `fork` is excluded
because a fork always inherits the parent model and ignores the parameter, making the demand
unsatisfiable; and unknown types pass, so a new plugin agent is not blocked by a list that has not
heard of it. The type is also resolved against `.claude/agents/` and `~/.claude/agents/` before
falling back to the manual list: an on-disk definition missing `model:` is gated identically to a
built-in, not just the six named types above.

End-to-end on a headless run, same method as the skill gate — the model-less call was denied, the
reason reached the model, and it retried on its own:

```
call 1   subagent_type Explore   model absent   -> deny, reason delivered
call 2   subagent_type Explore   model "haiku"  -> ran
```

`claude/hooks/test-agent-model-gate.sh` covers the deny, the tier mapping in the reason, each of
the three boundaries above, and both fail-open paths.

### The Workflow tool leaks the same tier, at fan-out

`agent-model-gate.sh` gates the `Agent` tool, but the `Workflow` tool spawns its own `agent()`
calls from inside a script, and the `PreToolUse` `Agent` matcher never sees them — they run
internal to the `Workflow` invocation. A script whose `agent()` calls never name a model runs
every one of them at the main loop's tier, and this is the fan-out case: a 15-agent sweep
inheriting the top tier costs more than the whole session around it.

Enforcement is `claude/hooks/workflow-model-gate.sh`, a `PreToolUse` gate on the `Workflow` tool.
It reads the script instead of the call, because the model choice is inside the script body, not
a top-level parameter. Three payload shapes carry the script:

```
tool_input.script       inline script source
tool_input.scriptPath   path to a script file on disk
tool_input.name         a named workflow, resolved outside the payload
```

Unlike `agent-model-gate.sh`'s payload, this one's evidence is two-tier. `script` (the inline
invocation) is now captured live — a dump hook on a real `claude -p` run at claude-code 2.1.234
recorded `PreToolUse` firing with `tool_name: "Workflow"` and `tool_input` carrying `script` as
its sole key. `scriptPath` and `name` remain unconfirmed by any recorded call: their field names
come from strings in the installed claude-code binary itself (`"Must provide script, name, or
scriptPath"`) plus the harness's own tool schema, not an observed request. `name` resolves to
`${CLAUDE_PROJECT_DIR:-$PWD}/.claude/workflows/<name>.js` for project-defined workflows, same
source. Upgrade path: register a capture hook against a live call that passes `scriptPath` or
`name`, the same way `script` was just confirmed and `agent-model-gate.sh`'s payload was
confirmed at claude-code 2.1.220.

The check itself: scan the raw script text for a `// model: inherit` comment on its own line —
the explicit opt-in for main-loop tier, anchored to a whole line so it can't be smuggled inside a
string literal or prose. Absent that, flatten the script (newlines/tabs to spaces, so a multi-line
option object and an `agent\n(` split across lines both read as one line) and scan for `agent(`
— with a non-identifier boundary before `agent` so `subagent(`/`delegateAgent(` don't
false-trigger — and, if present, for `model` in OPTION-KEY POSITION: preceded by `{` or `,` and
followed by `:`, `,`, or `}`, matching `{model: 'haiku'}`, multi-line option objects,
`phases: [{title: 'X', model: 'opus'}]`, and the ES2015 shorthand `{model}`.

The first version checked for the bare token `model` anywhere in the script, which false-passed
on any mention of the word with zero actual model options — prompt text like
`agent("review the pricing model")` denies nothing under a substring check. A second version
required `model` followed by an optional quote and colon (`{model: 'haiku'}`-shaped), which
narrowed but did not close the gap: it still matched a `model:`-shaped token inside plain prose,
e.g. `"review the business model: freemium tier"` in a prompt string, because nothing anchored
the match to an option object. The option-key-position check (`model` preceded by `{` or `,`)
closes that — prose has a word or space before `model`, never `{` or `,` — while still matching
the option-shape cases above. It does **not** close every gap: see the ceilings below.

Ceilings, same shape as the agent gate's:

- **Per-script, not per-call.** Parsing JS argument objects with grep lies, so a script that sets
  `model` on one `agent()` call and omits it on another passes. Upgrade path: a real per-call scan
  of `agent(` option objects, or a linter run on the persisted script file.
- **Built-in named workflows are unscanned.** `name` resolves to a project file only when one
  exists at `.claude/workflows/<name>.js`; a built-in workflow shipped by the harness has no such
  file, so the gate has nothing to read and fails open. There is no manifest here to tell "no file
  because built-in" apart from "not found", so both fail open identically.
- **`name` is untrusted input.** It is interpolated into a filesystem path, so anything shaped
  like a path (`/` anywhere, or a leading `.`) skips resolution rather than being joined into the
  workflows directory — the same traversal boundary `agent-model-gate.sh` applies to
  `subagent_type`.
- **A `{`/`,`-preceded `model:` inside a string literal still false-passes.** This is a text scan,
  not a parser, so it can't distinguish an embedded JSON example (`{"model": ...}` quoted inside a
  prompt string) from a real option object. The ES2015-shorthand match widens this slightly — a
  string containing "…, model, …" can also false-pass. Upgrade path is the same one as the
  per-call gap above: a real parse of the script instead of a grep over its text.
- **Prose containing `agent(` still false-denies.** A comment or string like "notify the
  agent(s) when done" trips the trigger with no real spawn behind it. Safe direction — a false
  deny is recoverable by retrying with `model` set, unlike a false pass — so left as a ceiling
  rather than chased further.
- **The option-key match runs over the whole script, not scoped to `agent()` calls.** The
  per-script wording above reads as if a matched `model` option has to sit on some `agent()`
  call, but the grep has no such scope: any `{`/`,`-preceded `model:` anywhere in the file
  satisfies it, including an unrelated object literal in plain code — `const carModel = {model:
  "civic"}` false-passes the entire gate, with zero agents actually receiving a model. Upgrade
  path is the same per-call parse named above; a real parse can scope the match to an `agent(`
  call's own argument object instead of the whole file.
- **Content past the 262144-byte read cap is never scanned.** The cap exists for the hang
  rationale stated inline (an unbounded read on a huge script or file would hang the hook), but
  it doubles as a scan-coverage boundary: an `agent()` call sitting after byte 262144 in a large
  script is simply never read, so it fails open exactly like a script with no `agent(` calls at
  all — the scan never sees the call, so the model check never runs. Upgrade path: stream the
  read instead of truncating it, or deny outright when the source
  is larger than the cap rather than silently scanning only its head.

`claude/hooks/test-workflow-model-gate.sh` covers the substring-bypass regression, the `script`,
`scriptPath`, and `name` resolution paths, the `// model: inherit` escape hatch, and both
fail-open paths.

### Decision: the main loop stays on Opus

Routing the main loop to Haiku is rejected. It addresses 0.3% of spend and gives up judgement
that is load-bearing. The context-ceiling rule the routing depended on requires the model to
predict a task's cost before starting it; measured compliance on Haiku was **1 of 4** runs where
the rule applied. The 242k-token payload below also exceeds Haiku's 200k context window outright.

### Decision: exploration stays on Sonnet

`ecomono-explore` was A/B-tested against Sonnet 5.5 on three real tasks: model-routing map,
hook wiring, and the `mem_save` → `mem_judge` trace. The Sonnet 5.5 and Haiku 4.5 runs went
through the `Agent` tool (`ecomono-explore` subagent).

Haiku 4.5 (`claude-haiku-4-5-20251001`; the `haiku` alias resolved to it in these runs,
Claude Code 2.1.289) stated a false negative as fact in two of the three. It reported "no
model gating validation" although `agent-model-gate.sh` exists, and "no integration test"
after missing `opencode/plugins/storage/test_conflicts.ts`. It also cited the nix-store
bundle instead of the `.ts` source. Exploration output feeds every later decision, so a
confident "none exists" compounds. Haiku 4.5 also used 2-3x the tokens (52-76k vs 20-30k for
Sonnet) and about 3x the wall time.

Haiku 5.5 (`claude-haiku-5-5`) ran through `claude -p --agent ecomono-explore --model
claude-haiku-5-5`, because the `Agent` tool's `model` accepts only aliases, so that arm is
not like-for-like. A spot-audit of its claims found no factual error (n=3, one run each, too
few to establish reliability), and it marked what it could not check as unverified. Two
findings were absent from Sonnet's hook-wiring report: `check-hook-install-drift.sh` skips
multi-word (node-wrapped) commands, and `check-diff-size.sh`'s `ask` blocks headless runs,
which that script already documents as intended. Cost was not compared: Claude Code warns
`unrecognized_model` on stderr and reports `costBasis: "unknown"` in `modelUsage`, so its
cost figure for the model is unreliable.

Exploration stays on Sonnet. While `model: haiku` dispatches show
`claude-haiku-4-5-20251001` in the transcript's `model` field, setting it deploys the model
that failed. Once they show `claude-haiku-5-5`, that permits a like-for-like re-test through
the `Agent` tool, not a switch; the re-test's tasks, ground truth and cost basis are set when
it is designed. Read the served model from the transcript, never from the alias.

### Decision: gate retries escalate, verify runs on Opus

A same-model retry repeats its own blind spot, so a gate FAIL re-runs the phase one tier up
(`haiku → sonnet → opus → fable`) via an explicit `model` on the `Agent` call. A phase whose
starting tier is Opus re-runs once on Fable, the last rung. On omp `fable` maps to the custom
role `@fable`. omp gives a custom role no default, so the spawn handler returns
`[@fable, fable]`: an unbound role matches no model and omp moves to the bare word, which it
fuzzy-matches against the authenticated models itself, first match wins. A bound role whose
candidates are all unauthenticated reaches the bare word the same way. `ecomono-sdd-verify` runs on Opus as final validation
before archive. Opus costs about 1.7x Sonnet at list price (see "Model tier is 5x, not 60x";
its 5x is Opus vs Haiku), accepted because verify runs per change or attempt, not per file.
OpenCode is out of scope: it pins its own map in `opencode/opencode.json`.

### `routing.json` is the single source of model and effort routing

`claude/hooks/routing.json` holds the tier ladder, the roles (model, effort, and where it
applies `maxTurns` / `omitClaudeMd`) and which role each agent plays. The agent frontmatter,
the orchestrator's model-assignments table and tier-up ladder, and the final verdict line the
review agents and `ecomono-sdd-verify` owe are copies of it, and `check-routing-drift.sh`
fails with one `DRIFT:` line per mismatch (fixtures in `test-routing-drift.sh`). Change the
table first, then the copies. The verdict line (`VERDICT: CLEAN|ISSUES`, `PASS|FAIL`) exists
so the outcomes meter in `measure-cost.py` stops reading reviewer finals as `unknown`.

### Decision: each rung lists model candidates across providers

`routing.json` also holds `candidates`: per rung, an ordered list of `provider/id` selectors.
It exists to spread omp work across providers by cost, and so that a provider without access
breaks nothing and joins once it is authenticated. Claude Code gains nothing from it: its
`Agent` tool accepts only the four tier words, so its selection stays the ladder over the
Anthropic aliases.

On omp the selection is native: `modelRoles.<role>` accepts a list, and the first
authenticated entry wins when a session or subagent starts. `omp/roles-snippet.ts` prints
that binding from `candidates` and `TIER_ROLE`; the consumer merges it into the keys already
in `config.yml`, and ecomono never writes that file. This reverses
"ecomono ships no model ids" (omp target > Open questions, resolved). The ids now sit in one
reviewed table, at the price of going stale: `check-routing-drift.sh` validates their shape
only.

No model switch inside a run, ruled out as impractical. The snippet sets
`retry.modelFallback: false` (and pins `retry.usageAwareFallback: false` and
`contextPromotion.enabled: false`), because the leftover entries of a role's list otherwise
become a subagent's run-time fallback chain. The cost, read from the omp 18.22.0 source: omp
skips a usage-limited provider at spawn only through `usageAwareFallback`, which needs
`modelFallback`. With both off the limited provider's credential still counts as
authenticated, so a rung whose first candidate is out of quota fails until the limit resets
or the list is reordered. Accepted: the order is edited by hand.

Ceiling: a subagent whose rung has no usable candidate is not reliably stopped. When omp
knows the candidates' models but has a working credential for none of them (and, on the
`fable` rung, the bare word matches no authenticated model either), it runs the subagent on
the parent session's model, which is the silent inheritance the spawn handler otherwise
prevents. README.md lists the cases, stale ids included. Nothing in ecomono detects it.
Upgrade path: have the handler compare the rung's candidates with the authenticated models
omp's extension API lists.

Order inside a rung is the policy, since the first authenticated candidate takes every spawn.
Placement rests on public benchmarks, which separate the haiku class well and the sonnet, opus
and fable classes poorly (the Anthropic references lose their own order on 7 of 16). GPT-6.1
Terra leads the sonnet rung on cost per task. `openai-codex/gpt-6-astra` sits behind Opus as a
backup; the comparison measured GPT-6.2 Astra, which that provider does not list. A bench on
this repo's own tasks is the upgrade path before a non-Anthropic model goes ahead of the
reference on the opus or fable rung.

### What saves tokens: context isolation

Delegation pays through keeping bulk out of the main thread's permanent context, not through
model-price arbitrage. Measured on the same prompt, with and without delegating:

```
delegated:  $0.0959   main-thread context  31,696 tok  (baseline, intact)
inline:     $0.0336   main-thread context  93,656 tok
```

Delegating cost 2.9x more up front and avoided 62k of permanent context growth. At Opus
cache-read prices that pays back in **2 turns**; over a 200-turn session it is roughly 100x.
Median return payload across 90 real `Agent` calls: **465 tokens**.

### Reference skills: a rare spike, not the driver

Skills load whole, up front, before their size is knowable — the only context source where the
price is invisible until after it is paid. Measured in one session of this repo, invoking
`claude-api`:

```
skill payload injected (message 11 of 72)   ~242,000 tok
prefix per message before                       44,257
prefix per message after                       386,708
attributable cost over 61 later messages          ~$7.4  of the session's ~$20
```

~37% of that session's cost was one skill body re-read 61 times. Compression via delegation:
242k → 465 tokens, ~520x.

**That figure is one session, and it does not generalise.** Sweeping all 80 transcripts for
skill-body injections found 16, across 14 sessions:

```
421,210 tok  claude-api      of which 242,150 is the session above and 179,060 one other
 25,490 tok  unidentified
  3,950 tok  dataviz
```

Two sessions hold 93% of all skill weight ever loaded here; every other injection lands between
620 and 12,750 tokens, which is noise. At corpus scale reference skills are **~1% of spend** — a
rare spike with one culprit, not a systemic driver. The gate is worth keeping because it is cheap
and fails open, but it should not be sold as the main lever, and the session that produced the
242k figure was atypical precisely *because* the work in it was about API pricing.

The actual driver is `turns × context size`. 9,692 assistant messages against a ~160k average
prefix is what produces 1.55B cache reads and half the bill. `Bash` illustrates it: 2,459 calls at
a median of 110 tokens of output each — the cost is not what a call returns, it is that a call is
a turn, and every turn re-reads the whole prefix.

An earlier draft explained the size with two aggravating factors: a 980K bundle on disk with no
`SKILL.md`, so the harness inlines the whole tree instead of using progressive disclosure, and
456K of per-language docs all inlined because this repo has no detectable source language.
**That explanation is unreproducible** — see "Harness-shipped skills" above: at claude-code
2.1.220 no such tree exists anywhere on this machine. The 242k figure itself stands, confirmed
twice by `cache_write`; only the account of *why* it is that large was resting on a disk layout
that cannot be found.

The skills in this repo are correctly structured by contrast: `SKILL.md` of 2–13KB against
bundles up to 148K, with zero inlined `<doc>` blocks — heavy content sits in reference files
loaded on demand.

The actionable split is by skill *kind*, since size is unknowable before invocation:

- **Process skills** (`ecomono*` — brainstorm, plan, tdd, debug, cut, review) are small and
  shape the whole turn → inline.
- **Reference skills** (docs, data tables) are large and get consulted → invoke inside an
  `Agent`, whose context dies on return.

### Decision: port four superpowers skills, retire the plugin

The plugin shipped 14 skills; 6 were ever invoked here, ~10 times total. It cost ~840 tok/turn of
skill listing plus a `SessionStart` hook that injects the whole `using-superpowers` body every
session — measured at a 868-token median and 5.6M token-turns of carry — to state a
skill-discovery rule `claude/CLAUDE.md` already carries under "Contextual Skill Loading". Pure
duplication.

Ported to `agent-skills/` under the ecomono prefix, so our implementations stay distinguishable
from third-party ones, at 480–600 tokens each against the plugin's 9–10KB originals:
`ecomono-brainstorm`, `ecomono-plan`, `ecomono-tdd`, `ecomono-debug`.

Not ported, deliberately:

- `subagent-driven-development` — 28KB of dispatch protocol that `_shared/sdd-orchestrator.md`
  already covers.
- `executing-plans` — self-declared fallback for harnesses without subagents
  (`executing-plans/SKILL.md:14`); never applies here.
- The rest registered zero invocations.

The claim that superpowers "runs everything in one context" is false and worth recording, because
the port inherits the opposite. `subagent-driven-development/SKILL.md:10`: *"They should never
inherit your session's context or history."* `requesting-code-review/SKILL.md:79`: *"reviewing the
diff inline burns the context window you need to keep driving the work."* It is a hybrid —
brainstorming and planning inline, implementation and review isolated. The four ported skills keep
that split and name it explicitly.

### The two premises, now encoded

Delegation here was justified only by cost. Two corrections went into `claude/CLAUDE.md`:

**Attention, not just cost.** Superseded content — a traceback from before the fix, a rejected
approach, output from code since changed — costs the same as fresh evidence and actively misleads,
however small. A cost-only rule fires on large payloads and misses this entirely: `bash_search`
has a 106-token median, so cost says "cheap" while 2,116 of them say "noise, re-read every turn".

**Isolate with a subagent, not with `/clear`.** Both produce a fresh context, but they are not
equivalent, and the popular advice to `/clear` religiously omits the price. Measured across the 25
sessions that contain one:

```
skill_listing        re-injected to 9,397 tok avg   (vs 3,435 for a single injection)
deferred_tools       3,166 tok avg
agent_listing        3,045 tok avg
mcp_instructions     1,244 tok avg
```

A `/clear` re-pays the whole per-session structural block and discards the prompt cache, so the
next turn is full-price input rather than a cache read. A subagent returns a 434-token median and
leaves the main thread's cache intact. Subagent strictly dominates for isolation; `/clear` is for
a real change of task.

### Where the context actually goes: 283 transcripts, carry-weighted

The corpus sweep above ranked categories by raw payload. Raw payload is the wrong unit: an
injection is re-read on every *later* API call in the session, so a small result landing early
outweighs a large one landing last. Re-measured across 283 sessions and 12,479 main-thread
assistant calls, weighting each payload by the turns that follow it (`carry`, in token-turns):

```
 83.7M  18.1%  bash_search      2,116 calls  median   106 tok   <- delegatable
 79.3M  17.2%  read_file          578 calls  median   570 tok   <- delegatable
 65.5M  14.2%  skill_listing      264 inj.   median 3,435 tok
 36.9M   8.0%  SessionStart hooks               plugin loaders
 29.3M   6.3%  agent_listing                 median 2,126 tok
 27.5M   6.0%  deferred_tools (MCP)          median   998 tok
 20.5M   4.4%  bash_test_build    572 calls  median   108 tok   <- delegatable
 14.5M   3.1%  nested_memory       28 inj.   max   21,531 tok
  4.9M   1.1%  edit_write         765 calls  median    42 tok
  2.4M   0.5%  mcp_docs (context7) 13 calls  max    1,646 tok
  1.3M   0.3%  web_fetch_search    44 calls  max    1,278 tok
```

Two conclusions, both of which cut against the intuitive read:

**~44% of carry cannot be delegated at all.** `skill_listing`, hook loaders, `agent_listing` and
`deferred_tools` are fixed per-session injection — no subagent touches them. They are a config
diet, not a delegation problem. Median structural overhead is **5,827 tok** per session (p90
15,029), paid on every call before any tool runs.

**Fetching is not a driver.** `WebFetch`/`WebSearch` cap at 1,278 tokens and context7 at 1,646 —
results arrive already distilled, not as raw pages. Screenshots: 2 in the entire corpus. Rules
for either would be speculative weight; none were added.

`edit_write` at 1.1% of carry (median 42 tok, 765 calls) confirms the asymmetry the delegation
rules rest on: **reads are expensive and discardable, writes are neither.** Routing edits to a
cheaper subagent would add a cold file read and a prompt restating the diff, to isolate 1% of
carry. 42.9% of all tool-result payload already lives in sidechains, so isolation works where
it is applied — the gap is compliance, not mechanism.

Usage data from the same sweep, for pruning the fixed 44%:

```
skills      91 ever listed    17 ever invoked   74 never    ~56 tok each per turn
MCP         claude_ai_*: 6 of 7 servers at 0 calls, listed in ~144 sessions each
agents      general-purpose 69 spawns   vs   ecomono-explore 7
```

The `caveman`/`ck`/`ponytail`/`engram` skill families in that "never invoked" set are historical —
`installed_plugins.json` now holds only `superpowers` and `typescript-lsp`, so those 31 listings
are already gone. The live residue is the zero-call `claude_ai_*` servers and this repo's own
unused skills.

The agent split is a real finding: the rule names `ecomono-explore`, but delegation actually
routes to `general-purpose` 10x more often. `ecomono-explore` is read-only, so any task that
ends in an edit cannot use it — there is no general writer agent to fall back to.

### Effort: measured, then left alone

A third arm ran the same four tasks on Opus at `effortLevel: medium`. Behaviour changed
substantially:

```
turns/run     high 7.4  →  medium 4.9   (-34%)
tools/run     high 5.8  →  medium 3.9   (-33%)
output/run    high 1844 →  medium 1224   (-34%)
```

On the exploration task both arms produced the same answer with the same file-and-line
citations, so `medium` lost nothing there. Its **cost** numbers are unusable: passing
`--settings` to override effort broke cache reuse, so every run in that arm paid 11–48k of
`cache_write` at 2x where the control paid 104–199 tokens of it. That is a harness artifact, not
an effect of effort.

This was first dismissed by pricing it against output: output is 18% of spend, so a 34% cut is
worth ~6%, which did not justify the quality risk. **That framing was wrong.** The load-bearing
number is not output but the -34% in *turns*, and turns drive `cache_read` — 50% of spend, since
every turn re-reads the whole prefix. On that basis the change is worth roughly **17%**, about
seventeen times the reference-skill gate above.

It is still not shipped, because only exploration was verified equivalent and 97% of spend sits in
long sessions doing design and debugging, which is what `high` buys. But it is now the largest
measured lever available and deserves a real trial rather than a dismissal: set `medium`, work
normally for a week, and compare transcripts before and after. That measurement costs nothing —
the data accumulates in `~/.claude/projects` on its own — and it avoids the cache confound that
made the headless arm's cost figures useless.

### Rate limits are counted in tokens, not dollars

The two meters diverge. `cache_read` is billed at 0.1x input but counts **in full** against plan
rate limits, and it is ~95% of the tokens a long session moves. Dollar intuition therefore
mispredicts limit consumption by an order of magnitude: a session can look moderately priced and
still exhaust an hourly allowance.

The session that produced this document is the worked example. 205 messages, a 534,804-token
prefix by the end, and **88,130,387 tokens against the limit** — 84M of it cache reads. Roughly
31k of that prefix is the base system prompt, 242k the `claude-api` body loaded at message 11, and
the remainder accumulated tool output and printed tables. Measuring the failure mode inside the
session being measured is what produced it, which is why `CLAUDE.md` now also routes measurement
output to a file rather than into the thread.

The cheapest optimisation for a session already in this state is not a config change — it is a new
session. A fresh one starts at ~31k, 17x cheaper per turn.

### Files changed

- `claude/CLAUDE.md`: added `## Context discipline` — the ceiling rule, the large-file rule, the
  process-vs-reference skill rule, and a rule routing measurement output to a file rather than
  into the thread. ~140 tokens of permanent prefix.
- `claude/settings.template.json`: unchanged. `effortLevel` stays `high`, `model` stays
  `opus[1m]`.

Rejected from the earlier draft:

| Proposed | Rejected because |
|---|---|
| `settings: model → haiku` | 0.3% of spend; costs the judgement the main loop needs |
| Lean-rewrite `CLAUDE.md` | 1.1k of a 31k prefix = 3.5%; noise |
| `agents/sdd-orchestrator.md` | Duplicates the existing 32KB `agent-skills/ecomono-sdd-shared/sdd-orchestrator.md` |
| `agents/sdd-orchestrator-opus.md` | A second copy of the same file; guaranteed drift |
| `agents/explore-agent.md` | The built-in `Explore` agent already covers it |
| `commands/sdd-*` triggers | They already point at the orchestrator protocol |

The earlier draft's stated problem — "the SDD protocol loads every turn" — was already false:
`claude/CLAUDE.md` holds it as an on-demand pointer and `commands/sdd-*.md` read it only when a
cycle starts.

### Status: prompt rules ineffective, enforcement moved to a hook

End-to-end verification after the change reached `~/.claude/CLAUDE.md` (home-manager
generation `rdw36nm0…`): **neither rule fires.** On Opus, a question spanning three subsystems
drew 4 `Read` and 6 `Bash` calls inline with no delegation; a question about API pricing invoked
`claude-api` through the `Skill` tool in the main thread, writing 250,123 cache tokens and
costing $2.54 to answer with two numbers. That write figure also confirms the ~242k estimate
above to within 3%.

Two corrections follow. First, non-compliance is not Haiku-specific — the 1-of-4 figure above
should be read as a property of the rule, not the model: it asks for a *prediction* ("will this
need 4+ files?") before the work that would answer it. Second, the reference-skill rule loses an
instruction conflict it cannot win by wording: the persona block calls invoking a matched skill
through the `Skill` tool "a blocking requirement", and `claude-api`'s own trigger text says never
to answer from memory. Two specific, imperative, repeated instructions outrank one bullet — and
the conflicting one sits inside the persona markers, now `ecomono:persona` and no longer a third party's anchor.

That last point is platform-dependent and the original phrasing was too strong. `install.sh`
symlinks `claude/CLAUDE.md` and `opencode/AGENTS.md` from the repo, so on Arch/Debian a sync
follows the symlink and overwrites the repo file — edits there are indeed lost. On NixOS both
land as read-only nix store paths, so sync cannot write them at all and an edit survives. Editing
the persona is therefore futile on one install shape and durable on the other, which is not a
foundation to build enforcement on. The gate below stays the mechanism either way.

So the prompt rules stay as documentation of intent at ~110 tokens, and enforcement moved to a
`PreToolUse` gate on the `Skill` tool — `claude/hooks/heavy-skill-gate.sh`, registered in
`settings.template.json` alongside the existing `check-diff-size.sh` entries.

The mechanism was verified link by link before shipping: `PreToolUse` does match `Skill`; the
payload carries `tool_input.skill`, so a name is available to gate on; `permissionDecision:
"deny"` blocks the call; `permissionDecisionReason` reaches the model; and the model then
delegates on its own. Measured on the same pricing question that cost $2.54 inline:

```
without the gate   cache_write 250,123   $2.5413   body injected into main thread
with the gate      cache_write   1,714   $0.4222   body injected: none
```

Same correct answer, 83% less cost, 146x less cache_write on that invocation — and the saving
compounds mid-session, where the inline body would have been re-read on every later turn.

The route only exists while the gate lets the delegate through. Settings hooks also fire inside
subagents, and the gate read nothing but the skill name, so on 2026-11-24 a delegated lookup was
denied twice, once in the subagent and once in the subagent it spawned in turn, and came back
empty after 44k tokens. The weight branch now passes when the hook input carries `agent_id`,
which the harness sets only for calls made by a subagent. The ownership routes are unchanged:
`simplify`, `review` and `security-review` go to their ecomono equivalents whoever calls.

Two properties worth keeping in mind. The gate **fails open**: a missing `jq` or an unparseable
payload exits 0, because a gate that errors closed would block every skill in the session. And
the denylist is **manual and should stay short** — on a cheap skill the gate is a net loss (the
model spends a denied call plus a delegation round trip on something whose body was small), so an
entry belongs there only after its weight has been measured.

### Session handoff notice, not compaction

Turns above 200k context hold about 65% of main-thread cost, and at list prices cache reads are
about a third of session cost (34% measured). The user prefers a clean session over compaction, so
`claude/hooks/context-handoff.sh` (`UserPromptSubmit`) only advises: at or above
`ECOMONO_HANDOFF_TOKENS` (default 200000), once per 50k step, it prints a `systemMessage` for the
user and `hookSpecificOutput.additionalContext` for the model, which carries the session id,
transcript path and the steps (tell the user, save the summary, give the opener and
`claude --resume <id>`). The size is the last assistant `message.usage` in the transcript tail;
the last notified step lives in `${XDG_STATE_HOME:-~/.local/state}/ecomono/handoff/<session id>`.
It exits 0 silently for subagents (`agent_id`), without `jq`, and on any parse or read error.
`statusline.sh` shows `context_window.total_input_tokens` with a red `!` past the same threshold,
and `/handoff` writes the summary. Field names were checked on claude-code 2.1.329: the hooks and
status-line docs, plus one capture run for `systemMessage` on `UserPromptSubmit`, which the docs
leave open. `settings.template.json` is a seed: the hook entry and `env.CLAUDE_CODE_SUBAGENT_EFFORT`
reach a running harness only when applied to the live `~/.claude/settings.json`.

### The second reason the 4-file rule never fired

The diagnosis above — the rule asks for a prediction before the work that would answer it — was
right but incomplete. There is a second cause, and it is not a wording problem.

The harness injects two lines into the system prompt *below* `CLAUDE.md` and below the output
style: "Do not call the AgentTool unless the user requested it" and "Do not use workflows or
deep-research unless the user requested it". They are in no file this repo ships — checked
`claude/`, `skills/`, `agent-skills/`, `claude/output-styles/`, `~/.claude/plugins/`, and the
consuming `nixos-config`. Origin is unconfirmed: claude-code 2.1.220 ships as a native binary and
the string is not recoverable with `strings`, so whether a custom `outputStyle` is the trigger is
untested. The one cheap test is a session with `--output-style neutral`, checking whether the
lines still appear.

Either way the conflict is structural, and it explains the shape of the earlier failure: a
question spanning three subsystems drew reads inline and no delegation, because the last word in
the prompt said not to delegate unasked. Both gates only *shape* delegations that happen —
`agent-model-gate.sh` fixes the tier, `heavy-skill-gate.sh` redirects a heavy skill into a
subagent. Neither one causes a delegation, so an instruction suppressing them at the top left the
whole discipline inert.

The fix is a prompt rule, which this section otherwise argues against — justified here because the
thing being overridden is also a prompt rule, not a mechanism, and user instructions outrank the
output-style block. `CLAUDE.md` now states that the triggers *are* the standing request. The
workflows/deep-research half is left in force; nothing here wants those firing unasked.

The routing target changed with it. The rule named the built-in `Explore`, which has no
frontmatter and so inherits the main loop's model — `agent-model-gate.sh` denies it until a
`model` is passed, making every general exploration pay a deny plus a retry. `claude/agents/
ecomono-explore.md` carries `model: sonnet` and passes untouched. It is named `ecomono-explore`
rather than `explore` so that subagent-type resolution can never confuse it with the built-in.

### Reproducing the measurement

Transcripts at `~/.claude/projects/*/*.jsonl` carry per-message `usage`. Sum
`cache_read_input_tokens + cache_creation_input_tokens` per assistant message for real prefix
growth, and price reads at 0.1x input, writes at 1.25x (5m TTL) or 2x (1h TTL). Do not estimate
from a token count alone — cache state dominates the result.

`measure-cost.py` at the repo root does this over every transcript, subagents and workflow agents
included: `python3 measure-cost.py` reports the last 30 days, `--from/--to` and `--base/--new`
set the windows, `--sections` picks among bucket totals, composition, models, priced and reach, plus the opt-in
`limits`, `context`, `floor` and `outcomes` (not in the default run).
It prints two views, and they disagree on purpose. W is the fixed-weight proxy above. The priced
view uses the list prices in its `PRICES` table, where a cache read costs 0.05x input on Opus and
Sonnet and 0.025x on Fable, not 0.1x. Measured over 2026-10-18..2026-11-24, cache reads are 54% of
W but 34% of estimated USD, and 68% against 35% on the main thread alone, so any share quoted from
W overstates what re-read context costs. The same run put assistant prose at 1.5% of main-thread
W, 3% of direct-subagent W and 0.1% of workflow W: the register shortens what the user reads, not
what a session costs.

## The migration that made decision 1 true

Decision 1 above claimed `nixos-config` consumes this flake. It did not. `nixos-config` had no
`ecomono` input and no node for it in its lock; `modules/home-manager/claude-code/default.nix` and
`.../opencode/default.nix` sourced their own `./claude` and `./config` trees, and
`modules/home-manager/ai/default.nix` carried a line-for-line duplicate of this flake's activation
script. A rebuild rebuilt from those copies, so a change committed here reached nothing.

The symptom that exposed it: a hook shipped from this repo never appeared in `~/.claude/hooks`
after a rebuild. `~/.claude/CLAUDE.md` matched the `nixos-config` copy byte for byte and differed
from this repo — and had been missing the fourth `## Context discipline` bullet since it was
written, which is why that rule never fired in any session.

Neither tree was a superset, so the merge was not mechanical:

| Behind here | Behind there |
|---|---|
| engram → ecomono-memory rename across the SDD prose | `programs.opencode.skills`, never set by this flake |
| `_shared/sdd-orchestrator.md` | a 474K `memory.plugin.js` bundle this repo does not version |
| the top-level opencode `permission` block | 24 compressed opencode skill variants |

Three resolutions, each recorded where it belongs above: `skills = ./skills` closes the first gap;
`memory.ts` plus the shipped `storage/` replaces the bundle; the compressed variants go. The
`permission` block was the one real loss and the reason to check rather than assume — the
extraction had left it under `agent.orchestrator`, so the deny rules for `.ssh`, `.env`,
`credentials.json`, `*.pem` and `*.key`, and the `ask` gates on `git push`, `git rebase` and
`git reset --hard`, applied to one agent instead of every one. Restored at top level.

One regression was introduced and caught before shipping: this flake's activation script resolved
`claude` with `command -v` alone, where the deleted module used an absolute store path. The HM
activation service does not reliably carry the new profile on `PATH`, so plugin and MCP
registration would have failed silently. It now falls back to `config.home.profileDirectory`
before giving up, still without pinning a `claude` package.

The pattern behind all of it, and behind the persona blocks and the model inheritance above: a
value defined in one place while the consumer reads another. Every instance was invisible for the
same reason — an absent rule reads exactly like a followed one. That is why the enforcement in this
repo is hooks and drift checks rather than prose.

## omp target

omp (oh-my-pi) is the third harness, tested against 19.6.1. The README carries the user-facing side
(install paths, posture, every accepted ceiling, the opt-ins, the upgrade protocol); this section records
why the target is built the way it is. Evidence paths below are relative to the omp package sources.

### Base, single source, repo-tree contract

The target started from the draft that reused the most existing code. Taken from the others: an exported
factory `ecomono({repo, hooksDir, timeoutMs})` as the test seam, bash gates run concurrently with a
deny-beats-ask merge, a totality contract for the Claude hooks (`CLAUDE_HOOKS`, with a negative fixture), a
kill switch (`omp --no-extensions`), and a spike slice that ran before any code depended on its answers.
Rejected:

- An ecomono-owned `.mcp.json`: omp's dashboard writes `enabled` into the file a server came from, through
  tmp + rename (`mcp/config-writer.ts:273-324`), so a Nix store link there becomes a real file and breaks the
  next switch. `mcp.json` is a real file edited by a jq upsert of `command` and `args` only.
- A valve on the in-process path deny (neither host has one), a hand-written secret list, a custom glob
  converter, an unconditional block of the `github` tool, and a partial compression variant (a third behaviour).
- `[tier, @role]` model lists: a bare `sonnet` fuzzy-matches whatever authenticated model comes first, so
  roles alone could not steer tiers.
- A port of the loop-breaker: omp's native `model.toolCallLoopGuard` is on by default.

Single-source rules: executables are run, never re-derived; code is imported, never copied; data is parsed,
never restated; prose is linked, never generated. Every shared asset is resolved from
`REPO = resolve(dirname(realpathSync(fileURLToPath(import.meta.url))), "../../..")`. omp imports an extension from its realpath
and both install paths put a complete ecomono tree behind it (the checkout, or the flake source `${self}`), so
the extension never depends on `~/.claude/hooks`. That is also why the extension is linked from `${self}` on Nix
rather than copied from its own subdirectory.

| Shared asset | omp uses it as | Owner stays |
|---|---|---|
| `opencode/plugins/hook-runner/core.ts` | `runHook`: runs a Claude hook script with Claude's payload | OpenCode receipt gate and omp |
| `opencode/plugins/cave-compress/core.ts` | `STYLE` for `session.compacting` | OpenCode cave-compress and omp |
| `claude/hooks/ecomono-compress.js` | `compressBash`, `logStats` (CommonJS, lazy `createRequire`) | Claude hook and omp |
| `claude/hooks/{secret-access-gate,check-diff-size,review-receipt-gate,judge-standards-gate}.sh` | executed by `runHook` | Claude |
| `claude/hooks/ecomono-skill-registry.js` | `pi.exec("node", ...)` | Claude, OpenCode and omp |
| `claude/settings.template.json` `permissions.deny` `Bash(...)` | `rm -rf` literals, parsed lazily | Claude |
| `opencode/opencode.json` `permission.read` entries with value `deny` | path-tool deny globs, parsed lazily | OpenCode |
| `claude/agents/<name>.md` `tools:` | per-agent memory allowlist, parsed lazily, cached | Claude |
| `opencode/plugins/storage/*.ts` | prompt capture, dynamic import | OpenCode memory |

Two path resolvers exist on purpose, one per host. The OpenCode receipt gate keeps its copy of OpenCode's
`resolvePath` and the omp extension mirrors omp's `normalizePathLikeInput` + `expandPath` + `resolveToCwd`
(`tools/path-utils.ts`). They answer different questions, namely where each host runs a command, so sharing one
would make one of them wrong. The mirror can only widen what the deny check sees.

`hook-runner/core.ts` was moved out of `review-receipt-gate.ts` in its own commit, a move of `runGate`, its
EPIPE guard and the stdout parsing (empty allows; unparsable output, a missing `permissionDecision` and any
non-deny/ask decision fail open), apart from two declared changes, with every comment moved unshortened. Only host values became parameters
(`name`, `script`, `payload`, `cwd`, `timeoutMs`, `stripEnv`, `report`, `defaultReason`), so OpenCode keeps
its refusal text, its 30 s timeout and its env strip. Two OpenCode-visible changes are declared. The fail-open
log line now ends `this call was NOT checked` instead of `this delivery was NOT checked`, because the core
serves four gates and "delivery" is wrong for the secret and judge gates. And each link of the refusal reason
is read only when it is a string: a deny or ask with a non-string `permissionDecisionReason` falls through to
`systemMessage` or the default reason and still refuses. The old handler's `new Error(reason)` used the raw value
as the message (`5`, `[object Object]`) or threw a `TypeError` for an object with a non-callable `toString`;
either way the call was refused, so only the refusal text changes. This is not a deny-to-allow fix on OpenCode.

### Handler contracts

- **Error contract.** omp fails a `tool_call` closed on a throw, a rejection or its 30 s per-handler budget
  (`extensibility/extensions/runner.ts`). ecomono's gates fail open. Every handler body therefore runs inside
  one `safe()` wrapper that catches, logs through `pi.logger.warn` (or, for the `tool_call` handler and the
  `tool_result` post-checks, reports through `extensionFault`, below) and returns `undefined`; child processes get
  20 s (`GATE_TIMEOUT_MS`, which `test_gates.ts` holds under omp's 30 s) and run concurrently; there are no raw timers (`ctx.setInterval` only), no floating promises and no
  `console.error` (it draws over the TUI). No handler returns a `systemPrompt`.
- **Fail-open reporting.** `runHook`'s `report` is `pi.logger.warn`, plus the state log written by the core, plus
  one `ctx.ui.notify` per session when a UI exists. A `tool_call` handler that throws (a rejected confirm
  included) is reported the same way through the core's exported `logFailOpen`, to `tool-call.log`, so an
  unchecked call always leaves the same trace. So is a `tool_result` post-check that throws, to `tool-result.log`
  (the result passes unchecked), and an `opencode/opencode.json` that cannot be read or parsed, to `path-deny.log`
  (every path deny is off for the session). A fault in bash compression is not a skipped gate and stays a logger
  line. The state log gets every fault in full; the logger gets the first fault of each kind (`tool-call`,
  `tool-result`, `path-deny`) in the session, with a note that later ones go to the state log only, so a fault
  that repeats on every call does not flood it. The UI notice is once per session, on the first fault that has a
  UI, even if an earlier fault had none.
- **`ompPath(cwd, raw)`** mirrors omp's path normalisation: trim, outer double quotes, a leading `@` or `:`,
  `file://`, `~` and `~x`, then `resolve`. An internal URL (`skill://`, `artifact://`, `xd://`, ...) returns
  `undefined`. The path gate keeps `ssh://` parts and matches their URL path as text, whatever the host. A bash
  call whose `cwd` is an internal URL is judged on the session cwd: omp runs it in its embedded shell, which reads
  host files and runs external programs (`tools/bash.ts:2149-2166`, `internal-urls/url-filesystem.ts`), so
  failing open there would let a credential read skip the secret gate.
- **Handlers**, in registration order:
  - `tool_call` on `bash`: in-process `rm -rf` literal check, then `secret-access-gate`, `check-diff-size` and
    `review-receipt-gate` concurrently; any deny blocks, an ask is confirmed in the TUI and blocks headless,
    except that a headless ask from `check-diff-size` alone is dropped (it is a nudge, and omp's headless mode
    includes subagents).
  - `tool_call` on `github` with `op` `pr_create` or `pr_push`, and (omp 19) on `gitlab` with `op` `mr_create` or
    `mr_push`: synthesises `gh pr create` / `git push` and runs the diff-size and receipt gates. Ungated, an open
    owner decision: github `pr_update`, gitlab `mr_update`, `mr_note`, `mr_discussion_resolve`, `job_retry`.
  - `tool_call` on the path tools: the deny globs of `opencode/opencode.json`, selectors and lists peeled, archive
    members tested with `:` as `/`, a SQLite path cut after its `.db` wherever the selector has a `/`, each
    candidate also tested at its symlink target. The last matching key wins, as in OpenCode, and
    `test_paths.ts` holds the keys in byte order, the order the Nix deploy gives OpenCode. A file whose name ends
    in one of the six template names `secret-access-gate.sh` scrubs (its `for benign in` line, read by the
    extension) is judged by the name left without the template, while a directory glob still denies it, so the
    read gate judges what the bash scrub leaves: `prod.env.example` passes both, `server.key.env.example` is
    denied as `server.key`. The read globs and the bash patterns are not the same set, so a name only one of them
    covers still splits them (`id_rsa.env.example` leaves `id_rsa`, which the bash gate asks about and no read
    glob names outside `.ssh/`). The bash scrub drops the name anywhere in the command, so
    `cat .env.example.local` passes it while the read gate denies that file. The templates are not `allow` keys
    in `opencode.json`: OpenCode turns `*` and `**` alike into `.*`, which matches `/`, and its last matching key
    wins (`packages/core/src/util/wildcard.ts`, `permission` `evaluate`), so `*.env.example` there would also
    lift `**/secrets/**` and `**/.ssh/**`. OpenCode therefore denies the templates; `test_paths.ts` evaluates the
    keys with OpenCode's semantics and pins both hosts' verdicts. `edit` adds the targets named in its text input
    (hashline, apply_patch and sloppy `*** Edit File:` headers, `MV`, magic-mode `# path`, patch-mode `rename`), because omp's event
    normalizer derives `path` from hashline headers only when the call has none. The globs include `**/agent.db` and
    `**/agent.db-*`: omp keeps every provider credential in plaintext in `<agentDir>/agent.db` (table
    `auth_credentials`, plus its `-wal`, `-shm` and `-journal`), and the agent dir moves (`~/.omp/agent`,
    `~/.omp/profiles/<name>/agent`, `PI_CODING_AGENT_DIR`, XDG), so the globs key on the file name, which omp
    fixes (`getAgentDbPath`), and cover the live agent dir with no env read; `agent.db.ts` stays readable.
    `secret-access-gate.sh` has the same name for bash, plus `omp auth export` and `omp token`, which print the
    credentials without naming the file. omp's broker and gateway bearer tokens get the same treatment: the
    `**/auth-broker.token` and `**/auth-gateway.token` globs, the same names in the bash gate, and the
    `omp auth-broker token` / `omp auth-gateway token` commands that print them. `permission.bash` asks on all
    of these, with the glob-only gaps the README lists.
  - `tool_call` on `task`: the deny globs on every `sourceSession` given as a path (the bundled `seance` agent's
    input: an omp session id, or a path, one with `/` or `\` or ending in `.jsonl`, whose file omp forked into the
    seance child; omp 18.20.3 removed both, so on the tested omp the check is inert) and on the `@path` mentions of
    every item's `task` text and `steps` (omp reads them into the child's first prompt with no tool call; an item
    has no file field, see the mirror table), then `judge-standards-gate` once per item that names an agent; the
    script alone knows which agents are judges. omp repairs a double-encoded `task` or `context` after this event
    (`repairTaskParams`), so the extension mirrors that repair (`repairedTask`): mentions are scanned in the raw
    text and its decode, and the judge prompt is built from the decoded fields, which is where the child reads
    the heading.
  - `tool_call` on `mcp__ecomono_memory_*` from a subagent: allowed only for the tools in that agent's own
    `tools:` frontmatter. Bundled omp agents, `/tan` clones and the advisor have no file and pass.
  - `tool_result` on `bash`: peel the trailing notice block, `compressBash`, log to `stats.jsonl`; skipped for
    eval-bridged results and under `ECOMONO_COMPRESS=off`. Failing commands are compressed too (OpenCode does;
    head and tail keep the first error and the summary).
  - `tool_result` on `read`: the read post-check, which withholds content omp resolved to a denied file
    (`suffixResolution.to`, `displayReadTargets`, `resolvedPath`) and a directory listing that names one: with
    `isDirectory`, `resolvedPath` is the directory itself, so its entries are re-listed to omp's depth 2, hidden
    files included (`tools/read.ts` `#readDirectory`, `workspace-tree.ts` `buildDirectoryTree`), and checked. Since
    18.16.0 that tree also holds the children of `node_modules`, `.git`, build outputs and caches
    (`pruneExcludedDirs: false`); `directoryEntries` re-lists every entry, so it stays a superset.
  - `tool_call` and `tool_result` on `lsp` (on by default; one `action` enum, `lsp/types.ts:10-12` lspSchema, v19.6.1).
    The tool opens, moves, edits and reads files itself with no `read`, `write` or `edit` event, and its result is
    text only (`details` is `{action, success, request}`, never a file list), so the post-check scans the text for path
    tokens (`lspPaths`: split on whitespace and `,`, strip quotes, brackets, a `:line(:col)` or `(line,col)` suffix and
    trailing punctuation, keep a token with a `/` or a `.`; over-matching fails closed). A token with no separator, `file://` or `~`
    (the separator test includes a backslash) is a code word (`process.env.X`, `opts.env`, printed in each location's
    context line) and is judged only when it exists in cwd. The order: the name is first matched against the deny globs
    as `deny()` matches it, with no filesystem access; only a match is looked up (lstat, so a broken link counts), and
    a match that exists is judged and withheld, one that does not exist is a code word and passes. Each lookup costs 256
    bytes of the budget, so past 4096 of them the result fails closed; a name no glob matches costs nothing. `file` is the file omp opens (`resolveToCwd`, `lsp/tool.ts`) and is judged as the whole text like
    a path tool's `path`, for every action that carries one, `reload`, `capabilities`, `status` and `file: "*"` included
    (over-matching costs nothing); `action` is read in any case, as the approval does (`tool.ts:372-376`); the actions are an allowlist, the 14 of `types.ts:11-12`, and an unknown or non-string one is refused and reported through `drift()`. A result that
    lists a denied file is withheld with `details` cut. Per op:

    | op | decision | why, upstream |
    |---|---|---|
    | `definition`, `type_definition`, `implementation`, `references` | `file` denied; result withheld on a denied token | `file:line:col` headers and the context line read from each location (`utils.ts:190-196`, `diagnostics.ts:199-209`), `offTargetNote` (`tool.ts:287-306`) and `missingOccurrencesNote` (`completeness.ts:64-81`, appended at `tool.ts:1721-1735`, from a workspace grep), any file |
    | `symbols` | same; workspace scope (`file: "*"`) passes, result withheld | `name @ file:line:col` (`utils.ts:338-343`), `tool.ts:1328-1443` |
    | `diagnostics` | `file` judged as words (a `;` list, a glob: `utils.ts:475-528`); result withheld | `file: "*"` and a glob list every file with a report (`tool.ts:548-760`, `utils.ts:129-139`); a glob is judged by its result only |
    | `hover` | denied; use `definition` | tsserver prints literal types (`const KEY: "sk-..."`) of a symbol imported from a denied file: content with no path to judge (`tool.ts:1750-1767`) |
    | `code_actions` | list: `file` denied. `apply` anything but unset or `false`: denied | a chosen action applies a workspace edit or runs a server command, on files known only after the call (`tool.ts:1824-1889`, `applyCodeAction`) |
    | `rename` | denied unless `apply: false` (preview, result withheld) | `apply !== false` writes every file the server names (`tool.ts:1948-1988`); the default is to write |
    | `rename_file` | denied unless `apply: false`; the preview checks `file`, destination and every entry of a source directory, result withheld | `apply !== false` writes the `willRenameFiles` import rewrites to files only the servers name (`tool.ts:983`); the destination is `new_name`, beside the source when it holds no separator (`tool.ts:775-779`); `enumerateRenamePairs` moves the whole tree (`tool.ts:845`) |
    | `rename_file` of a symlink | previewed as one entry | omp lstats the source and moves the link, never its target (`tool.ts:790`, `:848`), so the walk does not follow it |
    | `request` | denied outright | any LSP method with any uri in `payload` (`tool.ts:1215-1309`): reads, `workspace/executeCommand`, edits; its targets are in no field the gate can read |
    | `reload`, `status`, `capabilities` | `file` denied when given | no file content; `capabilities` and `status` list server names only |

    The same budget as every deny: the result tokens are judged with `fromResult` (a token that exists as-is is free;
    one made into parts, by `:` cuts, is charged to the 1 MiB budget, so a limit hit withholds). `lspPaths` is linear
    (loops and a 24-byte slice, no regex run to the end of a long token). The directory walk of `rename_file`
    (`treeEntries`) lists the whole tree, symlinks not followed, and fails closed past 1000 entries of any kind, upstream's
    `MAX_RENAME_PAIRS` (`tool.ts:131`, files only; directories count here, so a tree of empty ones is bounded too).
    ecomono: ceilings. (1) A diagnostics glob is judged only by the files its result lists. (2) A path with a space is
    judged by its words, and one with neither `/` nor `.` (a bare `secrets`) is no candidate. (3) `rename` and
    `rename_file` are previews only: the model applies the change with `edit`.
    Every refusal is state-logged (`lsp refused: <action>, <reason>`).
    Upgrade path: `tools.restrictedFolders`, or `lsp.enabled: false`.
  - `tool_call` on `ast_edit`: denied outright (the reason: it stages previews that a bash-run `resolve` can apply
    without a hook; use `edit`). `ast_edit` writes nothing at the event: it runs as a dry run, returns the diff as a
    preview and stages the apply, which `resolve` runs. `resolve` and `reject` also run as shell commands, in-process
    in omp's native shell (exec/tool-command-host.ts), so no `tool_call` hook sees them, and a gate armed by an
    `ast_edit` result cannot cover a sibling call: omp emits the `tool_call` of every call of an assistant message
    before any of them runs (agent-loop.ts executeToolCalls), so a `sleep 70; resolve r` in the same message is judged
    first. A hand-written bash lexer for the `resolve` routes was bypassed in every probed form and was
    super-polynomial on `"$(` repeated; a stack gate mirroring omp's staged-preview queue failed on that timing. With
    no preview staged, `resolve` has nothing to apply. A bash-hosted `ast_edit` (omp mounts discoverable built-ins as
    shell commands) runs through `ExtensionToolWrapper` (sdk.ts:4473-4474), which fires `tool_call` too
    (extensibility/extensions/wrapper.ts:374), so the same deny covers it. Ceiling: a preview staged by a custom tool
    through `queueResolveHandler` (tools/resolve.ts); the two `resolve`/`reject` post-checks below stay for it.
  - `tool_result` on `grep`, `ast_grep`, `glob`, `find`: the search post-check. The path gate sees
    only the roots a call names, and a grep with no `path` returned lines of tracked `server.key`, `secrets/a.txt`
    and `.env` on omp 18.13.3. The paths omp lists in `details` (`files` and `fileMatches[].path` for grep and
    `ast_grep`, `binaryMatches` for grep (the binary files that also match, since 18.20.0), `files` for glob,
    `hits[].rel` and `lexicalFallback[].rel` for find (keyword lines with their snippets, listed when every judge
    request failed, since 18.20.3), and
    `parseErrors` for `ast_grep`, which names every file that failed to parse or to read, matched or
    not, as `<path>: <error>` or `<pattern>: <path>: <error>`, so every `: ` segment is checked) go
    through the same deny check, and a match withholds the whole result as an error, the way the read post-check
    does. A result is not filtered per file, because the text is not parsed.
  - `tool_result` on `resolve` or `reject` (omp 19; called directly): the
    result that settles a staged preview carries the source tool's own apply or reject result in
    `details.sourceResultDetails` (for a custom tool's preview, its `files`, `fileReplacements` and `parseErrors`; the
    applied diff lines are in the text), which goes through the same deny check and is withheld like a search
    result. `ast_edit` is denied at `tool_call`, so only a custom tool stages a preview here.
  - `tool_result` on `bash` with `details.toolCommands[]` (omp 19, `tools.commands` on by default): `resolve` and
    `reject` also run as shell commands through omp's tool-command host as raw tools, with no extension wrapper, so no
    inner `tool_call` or `tool_result` fires for them (verified in the code path, exec/tool-command-host.ts and
    tools/tool-commands.ts; not by a live run). The applied diff lines reach the bash output text and the tool's details sit
    in `toolCommands[].inner`. Every dispatch whose `tool` is `resolve` or `reject` has `inner.sourceResultDetails`
    checked like the direct result and the whole bash result is withheld on a match.
  - `tool_result` on `write` with `details.xdev` (omp 18: the settle result of `xd://resolve` / `xd://reject`, in
    `details.xdev.inner.sourceResultDetails`): inert since omp 19.1.0 removed `xd://`, kept in place and checked the
    same way; removing it is an owner decision.
  - **The deny is a read guard.** Its contract: no result channel (content, `details`, notices, the `details` omp
    persists in the session file) carries a denied file's bytes or its path text to the model. The withhold is
    itself a one-bit result, an accepted ceiling: whether a pathless or parent-rooted search is withheld tells the
    model that a denied file under the searched root exists and matches its pattern, so repeated calls can recover
    the content and, by narrowing `path`, the location; `tools.restrictedFolders` refuses such searches up front.
    A seance child loaded no extensions (`task/seance-policy.ts` at v18.16.0), so its `read`, `grep` and `glob`
    skipped the deny, an accepted ceiling until omp 18.20.3 removed the `seance` agent. Writes to a denied file the
    path gate cannot see are an accepted ceiling, in the class of `eval` and `debug`, which already read and write
    anything: `eval`, `debug`, and bash outside the secret gate's patterns. Gating `resolve` after a withheld
    preview cannot converge (on omp 18 `xd://resolve` had spellings a text match misses and `ast_edit` fired its
    `tool_call` nested; on omp 19 `resolve` takes only a reason, runs in-process in bash, and a call of the same
    message is judged before the preview exists), so `ast_edit` itself is denied. omp's switches cover the rest:
    `eval.py: false` and `eval.js: false`, `debug.enabled: false`, or `tools.restrictedFolders`, an approval prompt
    for any call at or below a listed folder (`tools/approval.ts` `restrictedFolderReason`), which blocks headless.
  - Both post-checks name the glob in their notice, never the file, so a notice carries no path the model did not
    type. That keeps the name out of the result, not the knowledge that a denied file exists there or where: the
    withhold itself tells that (the one-bit ceiling above). Both replace `details` with its number and boolean
    fields: omp persists `details` in the session file (`session-manager.ts` `appendMessage`) and the TUI renders
    `displayContent` from it, and omp keeps the original when a handler returns `undefined` or `null` for it
    (`extensibility/extensions/wrapper.ts`, `resultResult.details ?? result.details`), so an object is always
    returned.
  - `session.compacting`: the compression style hint. `before_subagent_spawn`: tier and inheritance routing.
  - `session_start` and `before_agent_start` (main only): skill-registry refresh, a one-time warning when `jq` is not on
    PATH (three gate scripts exit 0 silently without it), a one-time warning when
    `~/.claude/skills/ecomono-sdd-shared` is missing, the startup banner (the wallpaper's engraving, as an inline image when the terminal draws one (kitty, iTerm2, sixel; the
    PNG nixos-config builds, handed over in `ECOMONO_OMP_BANNER`), else a block-glyph cut; a widget above the editor, retired by the
    first prompt), prompt capture.
    `session_shutdown` closes the memory DB. The banner's module is imported on first use from `REPO`, inside its own
    `safe()`: a static import that failed would fail the whole extension and every gate with it.

### Settings mapping

Every key of `claude/settings.template.json` and `opencode/cli.json`, and the host settings of
`opencode/opencode.json`, maps to an omp default or to the item that covers it. ecomono ships no `config.yml`.

| Claude key | omp |
|---|---|
| `hooks` | the extension; each script is classified in `CLAUDE_HOOKS` (gates, compression, registry), the model gates are replaced by tier routing, `heavy-skill-gate` and `context-handoff` are not needed (gated skills ship only inside Claude Code) |
| `permissions.defaultMode: bypassPermissions` | `tools.approvalMode` defaults to `yolo` |
| `permissions.deny` `Bash(...)`, `Read(...)`, `Edit(...)` | the gates: `rm -rf` literals, the path deny, the read post-check |
| `env` (`CLAUDE_CODE_SUBAGENT_EFFORT: medium`) | nothing: Claude-only; omp subagent routing is the tier routing of the extension, not an env effort |
| `skipDangerousModePermissionPrompt` | nothing: `yolo` has no prompt |
| `model: opus[1m]` | not shipped; the user's `modelRoles` and `/model` |
| `effortLevel: high` | `defaultThinkingLevel`, whose omp default is already `high` |
| `outputStyle: Ecomono` | `PERSONALITY.md` (its five frontmatter lines are injected verbatim, accepted) |
| `statusLine` | omp's native segments; `usage` and `subagents` are documented opt-ins |
| `theme: auto` | omp follows the terminal |
| `preferredNotifChannel: notifications_disabled` | `completion.notify` (omp default `on`; `off` matches) |
| `enabledPlugins` | nothing: the Claude plugin marketplace is Claude-only |

| `opencode/cli.json` | omp |
|---|---|
| `theme: gruvbox` | omp follows the terminal |
| `opencode-subagent-statusline` | the native `subagents` segment, opt-in |
| `cyndaquill.tsx` | skipped: omp has no home-logo slot |

| `opencode/opencode.json` | omp |
|---|---|
| `default_agent: orchestrator` | no primary-agent slot (see below) |
| `model`, `small_model` | the user's `modelRoles` (`smol`, `task`, `slow`) |
| `compaction` | omp's defaults |
| `lsp` | omp's default (on), gated per op (see the lsp bullet, Handler contracts) |
| `mcp.context7` | the shared `CONTEXT7_MCP` pin in `lib/mcp.sh`, upserted into omp's `mcp.json` |
| `permission` blocks | the gates: read denies become the path deny, secret `bash` globs are the script, the git ask-globs are not ported (the receipt gate covers delivery; `bash.patterns` is the documented opt-in) |
| `provider` | credentials stay out of the repo |
| `share`, `instructions` | nothing needed |
| `agent` | omp uses the Claude agent files, linked per file (the orchestrator: see below) |

The OpenCode orchestrator is not ported as an agent. omp has no primary-agent slot, the SDD commands carry the
orchestrator pointer themselves, and omp's bundled agents stay spawnable. `task.disabledAgents` is the option
to hide them.

### Open questions, resolved

| Question | Resolution |
|---|---|
| Provider and models | Tiers become `@smol` / `@task` / `@slow` / `@fable` in `before_subagent_spawn`; silent inheritance goes to `@task`, and so does a selector that is exactly the main model (a ceiling: the event carries no selection source). Task items also carry an optional `model` (`task.perCallModel`, off by default), so with it on a model-chosen per-call model equal to the main model reaches that rule too. The consumer binds roles and per-agent `task.agentModelOverrides`. The handler returns roles (for `fable`, its role and then the bare word), never ids. Reversed since: ecomono shipped no model ids ("ids go stale and lock the provider"); `routing.json` now lists candidates per rung and `omp/roles-snippet.ts` prints the binding (see "Decision: each rung lists model candidates across providers"). |
| `xd://` mounting | Accept omp's default; the memory protocol arrives through MCP server instructions. Opt-ins `tools.xdevDocs: inline`, `tools.xdev: false`. |
| Symlinked extension imports | Yes, by source and by spike 1: realpath import, relative graph resolution. |
| Persona to subagents | `RULES.md` -> `opencode/AGENTS.md`, omp's only file-based carrier that reaches subagents; not also `AGENTS.md` (double injection). |
| Read-only agents writing memory | Guarded from each agent's own `tools:` frontmatter, keyed on `ctx.agent.name`. |
| Shared core location | `opencode/plugins/<name>/core.ts` (OpenCode's Nix store path is built from `opencode/plugins` alone, so a core outside it would break OpenCode). |
| Compress failing bash | Yes: head and tail keep the first error and the summary. |
| `PERSONALITY.md` frontmatter | Accepted verbatim to keep one file and one link. |
| Claude-only `CLAUDE.md` tail | Nothing in v1 (a third persona carrier); deferred. |
| Skill description compression | No repo-wide `SKILL.md` change; spike 2 recorded the previews. |
| Secret path gating | In-extension: the deny globs parsed at load, `Bun.Glob`, every omp path form, plus the read and search post-checks. No subprocess per read. Bash keeps the script. |
| `PI_CODING_AGENT_DIR` and profiles | `install.sh` honours `PI_CODING_AGENT_DIR`, else `$HOME/${PI_CONFIG_DIR:-.omp}/agent`; a named profile is a re-run with its directory. The flake hardcodes `.omp/agent`. |
| omp-only machines | Not a v1 target. The extension has no `~/.claude/hooks` dependency and warns once when `~/.claude/skills/ecomono-sdd-shared`, the remaining prose dependency, is missing. |
| Prompt capture | Shipped at OpenCode parity as an optional, independently droppable slice. |
| `jq` on Nix | The flake adds `pkgs.jq` to `home.packages`, next to `nodejs` and `bun`. The gate scripts run from the harness's own `PATH`, which the activation scripts' `${pkgs.jq}` does not reach, and three of them exit 0 silently without it, so a missing `jq` turns them off with no trace but the extension's one warning at session start. A user package is the smallest thing that puts it on that `PATH`; wrapping each script with an absolute `jq` would fork the scripts per platform. |

### Deferred, with triggers

| Item | Trigger | Upgrade path |
|---|---|---|
| Loop-breaker block | A session log shows two or more consecutive native loop-guard steers for one call | Lower `model.toolCallLoopGuard.threshold`; then extract `opencode/plugins/loop-breaker/core.ts` with polling tools exempted |
| Claude-only persona tail | Autonomous delegation is missed on omp | First set `task.eager: preferred`, a setting with no code: omp adds its own delegation guidance to the system prompt (`task/settings.ts` `cfgTaskEager`). Only if that fails, write an omp tail and generalise `check-persona-drift.sh` to N carriers. omp's "No subagents unless..." line renders only for a `gated` delegation bias (`prompts/system/system-prompt.md`), which 18.22.0 assigns to OpenAI's 5.6 revision alone (pi-catalog `rules/classes/openai.kdl`); Claude models get the unassigned default, `balanced` at 18.22.0 (`eager` at 18.16.0), which no longer pushes fan-out (pi-catalog `compat/axes.ts` `DELEGATION_BIASES`) |
| Skill description routing sentence | Routing misses observed on omp | Front-load a routing sentence repo-wide |
| Judge gate for eval `agent()` | An eval judge spawn observed | Run the script with an empty prompt from `before_subagent_spawn` |
| Search leak the post-check cannot see | A denied file's lines observed in a search result the post-check passed (its `details` lacked the path) | `tools.restrictedFolders`: an approval prompt for any call at or below a listed folder and for a recursive search rooted above one, in every approval mode, blocking headless (`tools/approval.ts` `restrictedFolderReason`); it does not filter inside the search |
| `lsp` diagnostics globs, a pathless token | A denied file's content observed through an lsp result the post-check passed | `lsp.enabled: false`, or `tools.restrictedFolders` |
| `debug` launch | A `launch` observed in a session | Run the bash scripts on `[program, ...args].join(' ')` |
| Writes to denied files | A denied file written through `eval`, `debug` or bash in a session | `eval.py: false` and `eval.js: false`, `debug.enabled: false`, or `tools.restrictedFolders` |
| `artifact://` read of a withheld result | One observed | Record N from the replaced content and deny `read artifact://N` |
| Prompt capture of omp's own prompts | Synthetic prompts observed in the memory database | Capture from `message_start` and keep `role === "user" && !synthetic && attribution !== "agent"` (needs `message_start` in `fake-pi.ts`) |
| omp-only machines | Requested | Repoint prose from `~/.claude/skills` to `~/.agents/skills` |
| Nix profiles | Requested | A module option for the agent directory |
| One compressor for Claude and OpenCode | The JS and TS copies drift | A separate change; Claude hooks run on node |
| Web tools for `ecomono-sdd-explore` on omp | Exploration needs the web on omp | Add `web_search` once Claude ignores unknown names safely |
| Consumer credentials in nixos-config | The user wants omp on Anthropic models | Export the sops key into omp's environment (consumer repo) |

### Version coupling

The extension relies on these omp 19.6.1 surfaces. The tested version is `OMP_TESTED` in
`omp/extensions/ecomono/index.ts`, the one source the smoke and fake-pi read; on any other omp the first main prompt
of a process warns once (`pi.pi.VERSION`) and blocks nothing, so an upgrade made outside the protocol is not silent.
A change to one of the surfaces is caught by one of three nets, in this order of strength:

- **The smoke** (`omp/tests/smoke.sh`), which drives real omp offline and fails on any other omp version unless
  `ECOMONO_OMP_UNTESTED=1` is set. It covers discovery (rules, persona, agents, commands, skills, the MCP memory
  bundle), `bash.{command,cwd}` through the secret and receipt gates, bash result compression, `read.path`
  through the path deny, `task.{tasks[].agent,agent}` through the judge gate, `github.op` through the receipt
  gate (where `gh` exists), the `before_subagent_spawn` payload, the model omp applies to the `@task` role, and
  `ctx.agent.{kind,name}` through the memory guard in a real child session.
- **A shape warning.** Where the extension reads a field by name and finds none, it still allows (failing
  closed would brick every session after an upgrade) and logs `ecomono: unexpected omp shape, <kind>: ...` once
  per kind and session: a `read` call with no `path`/`paths`, a `task` call with neither `tasks[]` nor `agent`,
  `ctx.agent` without a `kind` or a subagent without a `name`, a spawn without an array `patterns`, a
  non-error search result whose `details` has none of `files`, `fileMatches` and `hits`, a non-error `resolve` /
  `reject` result (direct, or an executed exit-0 bash `toolCommands` dispatch) that applies a staged tool
  (`sourceToolName`, `action: "apply"`) with no `sourceResultDetails` (a reject, "Nothing to reject", or a staged
  tool whose apply returns no details omits it normally, so only that last one can warn falsely), and a
  `pi.pi.VERSION` that is not a string, and a task `steps` that is not an array of strings (the gates read it all the same).
  The resolve/reject drift warning keys on a staged apply, so a rename of `action` or `sourceToolName`, or a reject that
  drops its details, is no longer detected by it; the withhold path is unchanged.
- **The mirror table** below, re-diffed on every upgrade.

Not covered by the smoke, and so resting on the fake-pi tests (events built by hand to the 19.6.1 shape) and the
mirror table: the read post-check (`details.{suffixResolution,displayReadTargets,resolvedPath,isDirectory}`), the
search post-check (`details.{files,fileMatches,binaryMatches,fileReplacements,hits,lexicalFallback,parseErrors}`)
and the `details` it replaces, the resolve/reject result withhold (`details.sourceResultDetails`, and
`details.toolCommands[].inner.sourceResultDetails` for a bash-hosted `resolve`/`reject`; `write`
`details.xdev.inner.sourceResultDetails` on omp 18), the
`sourceSession` deny, edit inputs, prompt capture, the compaction style and the `ui.confirm` flow. The
upgrade protocol in the README starts here. Ranges are relative to the omp, pi-tui and pi-utils package sources and
to the tagged pi-edit repository; the `ecomono:` comments in `omp/extensions/ecomono/index.ts` cite them at the code
that mirrors them.

Mirrored code, re-diffed on every omp upgrade:

| Mirror | Source range |
|---|---|
| `normalizePathLikeInput`, `stripOuterDoubleQuotes`, `normalizePathSeparators`, `expandPath`, `resolveToCwd` | omp `tools/path-utils.ts:82-134,336-337,350-355,553-554,615-622`; pi-utils `path.ts:60-70` (`expandTilde`) |
| Selector peel (`splitPathAndSel`, `foldListColons`, `hoistChunkRaw`) | omp `tools/details/read.ts` (`foldListColons` at :120); pi-tui `tools/read.ts:136-208` before omp 19 |
| `ssh://` path rule | omp `internal-urls/ssh-protocol.ts:80-103` |
| Search-root splitter `/[;,\s]+/` | omp `tools/search-approval-targets.ts:12` |
| `extractFileMentions` (task `@path` mentions) | omp `utils/file-mentions.ts:32-54,169-188` |
| Task items carry no file field, so the mentions in `task` and `steps` are the only task paths to deny. omp 18.19.0 removed `taskFile` (setting `task.file`) and 18.20.3 removed `sourceSession` with the bundled `seance` agent (an omp session id, or a path, one with `/` or `\` or ending in `.jsonl`, forked into the child; `task/seance.ts:110-132` at v18.16.0); the extension still denies a `sourceSession` given as a path, a check that is inert on the tested omp. The schema omp runs, `createTaskSchema`, declares `task` or `steps: "string[]"` and no file field, and deletes unknown keys (`"+": "delete"`); `keepItemModelKey` keeps only the `model` key on batch items. `validateTaskInput` accepts only a non-empty array of non-empty strings as `steps`, and not `task` with it | omp `task/types.ts:44-55,147-233`, `task/index.ts:319-340` |
| `repairDoubleEncodedJsonString` (`repairedTask`, the double-encoded `task` and `context`) | omp `task/repair-args.ts` (pi-tui `tools/task-repair-args.ts` before omp 19), called from `task/index.ts:507`; since omp 19 it also promotes a JSON-string `tasks` to an array, which `tasksArray` mirrors |
| Edit header grammar (`[PATH#TAG]`, `¶`, `*** ... File:`, `*** Move to:`, `MV`, sloppy `@@:open <path>`; `*** Edit File` is display-only history on omp 19) | omp `extensibility/tool-event-input.ts:38-106`; omp 19 `crates/edit/src/modes/hashline/input.rs` (the regexes became scanners), `tokenizer.rs` (identical to v18.22.0), `modes/sloppy/parse.rs` `header`, `file_path`; magic mode `# path` (`edit/magic-sections.ts` PATH_HEADER, FENCE) mirrored, over-matching |
| SQLite path end (`SQLITE_PATH_PATTERN`, `parseSqlitePathCandidates`, and from omp 19 the header-sniffed `parseSqliteSelectorBoundaryCandidates`) | omp `tools/sqlite-reader.ts:12,304-331`, `tools/read-sqlite.ts:65` |
| Agent frontmatter (`parseFrontmatter` on Bun.YAML, `tools:` through `parseArrayOrCSV`) | pi-utils `frontmatter.ts`; omp `discovery/helpers.ts` `parseArrayOrCSV`, `parseAgentFields` |
| Symlink resolution through a missing tail (`resolveEquivalentPath`) | pi-utils `dirs.ts` |
| Handler budget `EXTENSION_HANDLER_TIMEOUT_MS = 30_000`, which the gate timeout (`GATE_TIMEOUT_MS`, 20 s) must stay under | omp `extensibility/extensions/runner.ts:171` |

Surfaces relied on:

- Loader: `extensions/<name>/index.ts` discovery, realpath import, default-export factory (awaited), factories
  re-run per subagent session, relative graph resolution, `createRequire` with a computed path.
- Events: `tool_call` (fail-closed, 30 s, first block wins, fired for every call of a message before any runs),
  `tool_result` (chained, `{content, details, isError}`, an `undefined` or `null` `details` keeping omp's own),
  `before_subagent_spawn` (`patterns`, `modelRole`, `invocationKind`; `{model, note}` with role expansion),
  `session.compacting` (`{context}`), `before_agent_start` (`reason`), `session_start`, `session_shutdown`.
- `ctx` and `pi`: `agent.{kind,id,name}`, `hasUI`, `mode`, `model.{provider,id}`, `ui.{confirm,notify,setWidget}`,
  `setInterval`, `sessionManager.getSessionId()`; `pi.exec`, `pi.logger`, `pi.pi.VERSION` (a lazy SDK getter in
  19.6.1, read on a prompt rather than at startup).
- Tool inputs: `bash.command` (`cwd` is gone since omp 19.3.0; the extension still reads it, inertly), `gitlab.op`, `read.path` (selectors, `;` lists, `file://`), `grep`/`glob`/`find`/`write`/
  `ast_grep.path`, `edit.{path,paths,input}`, `github.op`,
  `task.{context,agent,task,steps,tasks[]}`; read
  `details.{suffixResolution,displayReadTargets,resolvedPath,isDirectory}`; search `details.{files,fileMatches,binaryMatches,hits,lexicalFallback}`,
  `ast_grep` `details.parseErrors`; `lsp.{action,file,new_name,apply}` and its result text
  (only that a path is one token of it; `rename_file`'s walk mirrors `enumerateRenamePairs`, `tool.ts:131,845`); the `resolve` / `reject` result `details.sourceResultDetails`, and for the same
  tools run from bash the post-check surface `details.toolCommands[].inner` (its `sourceResultDetails`)
  (omp 19; `details.xdev.{tool,inner.sourceResultDetails}` of the `xd://resolve` / `xd://reject` write result on omp 18).
- Output notices, MCP tool naming `mcp__ecomono_memory_<tool>`, MCP file discovery and the dashboard writer,
  `RULES.md`/`PERSONALITY.md`/agents/commands discovery, skills from `~/.agents/skills`, Handlebars command
  rendering, role aliases `@smol`/`@task`/`@slow`, `model.toolCallLoopGuard`, `shellMinimizer.enabled`, the
  `debug.enabled` / `eval.py` / `eval.js` / `lsp.enabled` defaults behind the
  accepted ceilings, `tools.restrictedFolders`, `bash.patterns`.

Last re-diff, omp tag v18.22.0 to tag v19.6.1 (rev 5ab17fa, github can1357/oh-my-pi), over the omp package sources and
the edit crate, so the tested version moves from 18.22.0 to 19.6.1. The extension API (the seven events, `pi.exec`,
`pi.logger`, `pi.pi.VERSION`, the `ctx` fields) is unchanged except `ctx.ui.setWidget`, whose factory now takes
`(ui, theme)` and returns a `render(width)` object; the banner's `{render, invalidate}` object still qualifies by duck
typing. Changed upstream, and handled here:

- The `lsp` tool (on by default, `lsp/tool.ts` at v19.6.1, rev 5ab17fa) had no gate: `rename_file` moves any file and
  rewrites imports, `hover` prints literal types, `rename`
  and an applied `code_actions` write to files the server names, `request` forwards any method and payload, and a
  result lists or quotes files. Now gated per op, see the lsp bullet in Handler contracts.
- A built-in `gitlab` tool: `mr_create` publishes a merge request and `mr_push` pushes commits. Both go through the
  diff-size and receipt gates as the github tool's `pr_create` / `pr_push` do (same two synthetic commands). Ungated,
  by the owner's decision: github `pr_update`, gitlab `mr_update`, `mr_note`, `mr_discussion_resolve`, `job_retry`.
- `resolve` and `reject` are tools (they were `write`s to `xd://resolve` and `xd://reject`); the settled preview's
  `details.sourceResultDetails` carries the source tool's files and diff lines, so both are post-checked like a search
  result. `ast_edit` is denied at `tool_call`, so only a custom tool's preview reaches them.
- `edit.mode` defaults to `sloppy`, whose file header is `@@:open <path>` (the `*** Edit File:` form is display-only
  history), and the event normalizer reads no path from it: `editTargets` now reads it, with the JSON-string decode. New
  `edit.mode: magic` names files as `# path` lines outside code fences, now mirrored by `editTargets`; it over-matches
  a column-0 `# ` line in any edit text when the rest of the line, read as one path, hits a deny glob, e.g. a script
  comment `# .env` (accepted, see the comment there). The edit
  crate was renamed `pi-edit` to `edit`, its header regexes became scanners, and its tokenizer is byte-identical.
- The task tool promotes a `tasks` string that holds a JSON array to the array after the `tool_call` event
  (`task/repair-args.ts` `parseStringTasks`), so the items of such a call reached a child unjudged and unscanned for
  `@` mentions; `tasksArray` mirrors it. `repairTaskParams` moved from pi-tui to omp, otherwise unchanged.
- Path mirrors re-read: `splitPathAndSel` is unchanged but for `hoistChunkRaw` (`a:1-3:raw,9:raw`), which the
  first-`:` cut already covers; `parseSqlitePathCandidates` is the same pattern, and omp 19 adds
  `parseSqliteSelectorBoundaryCandidates` (a SQLite file with any name, recognised by its header, ends at every `:` or
  `?`), which the old cut missed when the selector held a `/`. `pathParts` now also cuts the raw text at each `:` and `?`
  before resolving, which also closes `agent.db:t:a/../b` (a `..` in the key collapsed into the path; present since omp
  18). The cuts, the `;`/`,`/whitespace parts, the decoded JSON-array entries and the candidates of each part all cost a
  resolve, a realpath and a glob match in the synchronous handler, and the cost of one grows with its length, so a
  per-text cap on cuts did not bound it (1000 `paths` entries of 64 cuts, 64 cuts between 1000-component segments and a
  colon-free 1 MB `;` list each ran for seconds to a minute). One byte budget per `deny()` call now covers them: each
  part and candidate costs its length (at least 256), 1 MiB in all (256 candidates of 4096 bytes, about 300 ms), shared
  by every value, and a text over 4096 bytes (PATH_MAX, which the OS cannot open) is over it. Exceeding it is a `limit`
  hit, fail closed, never a dropped cut (a dropped cut could hide a real boundary), made while the parts are generated
  so the work before it stays linear in the input. A count of units false-blocked ordinary calls (an edit with 20
  column-0 `# ` lines, 130 patch headers, a grep of 129 paths), so bytes it is. A magic `# path` header is one path, the
  rest of the line (edit/magic-sections.ts PATH_HEADER), and is not split into words.
  Result post-checks are not model-proof by themselves: a model can create files with colon-heavy names and list them
  (glob, grep, a directory read), so omp's lists are no trusted input either. An entry that exists as-is is the file
  omp listed or opened and is checked with no `:`/`?` cuts, no split into words, no `.db`/`.sqlite` prefixes and no
  charge (its own path and its read-selector cut are the only candidates), so a 10k-entry directory listing passes;
  measured on the desktop, 30000 existing names of 100 words took 2.2 s before that and 0.4 s after, and 30 files under
  a 3500-byte directory of `.db:/` took 9.6 s before and 3 ms after. A 50000-entry directory of ordinary names takes
  about 0.7 s, so there is no count cap. A `parseErrors` entry over 4096 bytes is a limit hit before it is split on
  `: ` (the joins of an entry of N segments are quadratic: 20000 of them took 2.2 s). Every limit hit, a fail-closed
  block or a withhold, also writes a line to `ecomono.log` in the state directory, naming the tool and the size of the
  input. An entry that does not exist (a sqlite selector in `displayReadTargets`) is checked as
  typed text, its own text free and what is made from it (cuts, parts) charged to one budget per result, which
  withholds the result when exceeded. `realish` tries the whole path, then bisects for the longest resolvable head
  instead of walking up one component at a time. Measured on the desktop through the handler, each hostile shape above
  fails closed in about 100 ms or less, and the slowest allowed call (120 entries of 3900 bytes) takes about 270 ms.
  `ast-grep.ts` still sets `details.fileMatches` from every file of the result (now at `:316`, was `:385`);
  `extractFileMentions` differs only in skipping an `@s:` namespace mention, which the extension still checks.
- Notices: the bash result's trailing lines are now bracketed (`[took 1.23s]`, `[exit code N]`, `[timed out after Ns]`,
  `[shell busy; state not kept]`, ...), the spill link is `local://N.log`, and the minimizer adds two footer lines;
  `OMP_NOTICE` follows, and the omp 18 strings (`Wall time:`, `Command exited with code`, the two fork-shell lines,
  `artifact://`) are gone from it.
- A print run (`omp -p`) and every subagent get no personality block (`sdk.ts:5062`), so `PERSONALITY.md` reaches an
  interactive main session only; the smoke checks the link and the heading instead of the prompt.

Inert on omp 19, kept in place because removing a check is the owner's decision (each has a comment): the `write` +
`details.xdev` settle post-check (`xd://` is gone since 19.1.0), the read of bash `input.cwd` (the parameter is gone
since 19.3.0) and the `sourceSession` deny (inert since 18.20.3).

Recorded, no behaviour change: (a) `Image` and `TERMINAL` no longer exist in `@oh-my-pi/pi-tui`, so `banner.ts`'s picture
path never runs and the ASCII art always draws. (b) omp now minimizes bash output natively (`shellMinimizer.enabled`, on
by default) inside the executor, before our `tool_result` handler runs, so compression sees already-shortened text and a
long one is compressed twice. (c) A leading `cd X && ...` in a bash command is hoisted into the working directory
(`tools/bash.ts:2032-2051`). Fixed since: the delivery gates used to judge the session directory, so a delivery issued
as `cd other-repo && <push>` was recognised but judged against the session repository (its review mode, its receipt,
its diff). `claude/hooks/delivery-cwd.sh` now resolves the leading `cd`/`pushd` (same grammar as omp's
`extractLeadingCdTarget`: one path token, `&&` or `;`) and every `git -C`, and both gates run there. A directory it
cannot resolve statically is refused by the receipt gate when the session repo is armed. The diff-size reminder
instead falls back to the session repo and never prompts for it. OpenCode and omp get this for free, both pass the
raw command to the scripts.
The line citations of the earlier re-diff records below are the v18.22.0 positions they described.

Previous re-diff, omp tag v18.16.0 (rev 650f3a1) to tag v18.22.0 (rev 3e8cff3, github can1357/oh-my-pi), over the omp,
pi-tui, pi-utils and pi-catalog package sources plus the pi-edit grammar files, so the tested version moves from 18.16.0
to 18.22.0. The cited extension API code (the handler budget, the `details` fallback, the spawn event, the lazy
`pi.pi` getter) and the pi-edit header grammar moved without a content change. Changed, and handled here:

- `taskFile` / `task.file` was removed in 18.19.0 (absent from `createTaskSchema` and the task tool at v18.22.0): its
  deny, its test and its ceiling are dropped.
- The bundled `seance` agent and the task tool's `sourceSession` were removed in 18.20.3, and with them the ceiling of a
  seance child that loads no extensions. The `sourceSession` deny is kept and is inert on 18.22.0.
- `keepSeanceItemKeys` became `keepGatedItemKeys` in 18.19.0 and is `keepItemModelKey` at v18.22.0
  (`task/types.ts:56`), which keeps only the per-item `model` that `task.perCallModel` gates.
- `steps` (18.19.0, `task.steps`, off by default, on under rpc and acp) stands in for `task`: the schema declares
  `steps: "string[]"` (`task/types.ts:163`) and `validateTaskInput` accepts only a non-empty array of non-empty strings,
  and not `task` with it (`task/index.ts:263-285`). The @-mention deny and the judge gate read `steps` whenever it is
  present, whatever its type: a string, or every string leaf (object keys included) of a non-string, at any depth (an
  iterative walk with an explicit stack: no depth bound, no JSON-text fallback whose escapes would hide a mention, a
  cyclic value visited once), and `task` as well. An odd shape logs the `task steps` shape warning.
- The read selector also folds a colon-dash list (`a:20:40,85:100`, `foldListColons`, 18.18.9). The first-`:` cut
  already ends it at the file, and `test_paths.ts` pins it.
- Two new search `details` fields name files: grep's `binaryMatches` (18.20.0, the binary files whose content also
  matches, named in the text too) and find's `lexicalFallback[].rel` (18.20.3, keyword lines with their snippets,
  listed when every judge request failed). The search post-check read neither, so a denied file's path, and for find
  its matching lines, reached the model; both are now checked (`listedPaths`) and pinned in `test_paths.ts`.
- The bash tool's temporary-shell notice gave way to two fork-shell notices (`tools/bash.ts:574-577`), which
  `OMP_NOTICE` now peels (`test_compress.ts`).
- `expandTilde` moved to pi-utils (`path.ts:60-70`, same body) and `resolveToCwd` delegates to `resolveDirectory` with
  the same root rule; the archive-member line of the read prompt moved to `prompts/tools/read-sources.md`; pi-tui's
  `ThemeColor` gained `mdExtensionLink`, which fake-pi now accepts.
- The unassigned delegation bias is `balanced` instead of `eager`, so Claude models no longer get the prompt's fan-out
  push (the persona-tail row of the deferred table).

Every other cited range moved without a content change and was re-pinned, `sdk.ts:4454` in `test_contract.ts`
(now 4663) included. `alt+w` (the panel key at the time; the panel is since removed) is bound by no omp app keybinding and is not a reserved shortcut at v18.22.0 (the runner's reserved set is `extensibility/extensions/runner.ts:1455`; `alt+o` is `app.links.hint`, so it was skipped).

Previous re-diff, omp rev ebb4fcf to 650f3a1 (github can1357/oh-my-pi, tag v18.16.0, which is the installed version, so the
tested version moves from 18.15.0 to 18.16.0). No change to the extension API (`extensibility/` differs only in the
bundled `/review` and `/annotate` custom commands), the theme schema (`tui/src/theme/schema.ts`), the keybinding ids
(`tui/src/app-keybindings.ts`), `OverlayOptions` or the config CLI. Only cited line numbers moved (5 of the 83 recorded
citations, none with changed content), and they were re-pinned. The re-diff also showed that `alt+g`, the files/git
panel key, is the omp default of `app.local.open` (`tui/src/app-keybindings.ts:163`, handled in a global input listener
at `modes/controllers/input-controller.ts:450`), so the extension's shortcut never fired; the panel key (the side panel is since removed) became `alt+w` at that point,
bound by no omp app keybinding: `alt+w` is absent from `tui/src/app-keybindings.ts` at v18.16.0 and at v18.20.0 (tags); a local clone at HEAD 2999ca56b1 (v18.20.0-146) showed the same on 2026-11-13, a point-in-time observation of an unreleased tree.

Previous re-diff, omp rev 6c7cd82 to ebb4fcf (github can1357/oh-my-pi, both reporting 18.15.0, so the tested version stayed
18.15.0). The extension surface (`extensibility/`), the keybindings, the theme schema and the config CLI are
byte-identical. Behaviour notes: bash results gain `.minimized(...)` meta, shown as a TUI card line; the read
column-truncation notice still starts `[Some lines truncated to` and keeps its `:raw:N-N` hint; a new optional
`rawByteCap` (`packages/tui/src/tools/output-meta.ts:88`, wording at `:412-414`) only swaps "to read line N whole" for
"uncut, byte-capped at <bytes>"; `write` refuses column-truncated read output. Only cited line numbers moved, and they
were re-pinned.

Previous re-diff, 18.14.0 to 18.15.0 as installed (github rev 256b3211, a commit of master after the 18.15.0 release that
reports 18.15.0; the npm 18.15.0 tarballs, sha512-verified, differ from it only by later commits), over the omp,
pi-tui, pi-utils, pi-ai and pi-agent-core sources plus the pi-edit grammar files. Changed: a directory read also lists
the children of `node_modules`, `.git` and caches (`workspace-tree.ts` `pruneExcludedDirs: false`), which
`directoryEntries` already re-listed; the bash tool's own approval now also refuses an intercepted command (`policy:
"deny"`) before any prompt, with `execute()` keeping its own refusal, so a nested dispatch of one no longer fires
`tool_call` (the wrapper throws a pre-resolved deny before emitting it), and it is refused anyway; task items gained
an optional per-call `model` behind `task.perCallModel` (off by default), a model selector that reaches the extension
only as `before_subagent_spawn` patterns. Every mirror in the table, the result `details` the post-checks read, the
event names and payloads the extension subscribes to, the MCP tool naming and the pi-edit header grammar are
unchanged; the cited line ranges moved and were re-pinned, and the `exec/exec.ts` and `path-utils.ts` citations that
were already wrong in 18.14.0 were corrected.

Previous re-diff, 18.13.3 to 18.14.0 (the omp, pi-tui, pi-utils, pi-ai and pi-agent-core package sources, plus the
pi-edit grammar files from the tagged repository). Changed: task items gained `taskFile` behind `task.file`, now
denied as a path, with its contents a ceiling; `read` also fans a `;` list out on `ENAMETOOLONG`, and an opaque
`name:rest` that no MCP server advertises falls back to a plain path, both still under the same split and selector
cut; `out://` (a write-only reply channel) is new; the extension API only gained members (among them `link_activate`,
`registerAssistantTextRenderer`, `registerLinkScheme`, `startLive`). Every mirror in the table, the result
`details` the post-checks read, the event names and payloads the extension subscribes to, the MCP tool naming and
the pi-edit header grammar are unchanged (the Rust files changed by refactor only); the cited line ranges moved and
were re-pinned.

### Spike results

Recorded for omp 18.13.3; this table is the record the code comments cite. Every spike ran offline against a
mock provider, in a temp tree, with the data and state directories isolated. The spikes were not re-run on 18.14.0
or 18.15.0; every re-diff above found the loader and event surfaces they recorded unchanged, and what they list as
changed lies outside them.

| Spike | Result | Consumed as |
|---|---|---|
| 1, imports | Both layouts of the extension behind symlinks into a read-only tree resolve. `route: static`: relative static imports across trees work. `cjs: createRequire`: the CommonJS compressor loads through `createRequire` with a computed path. | Static imports for `STYLE` and the hook runner; `createRequire` for the compressor. Prompt capture stays dynamic regardless, so a storage fault cannot stop the gates loading. |
| 2, memory | MCP server instructions reached the system prompt. Two call shapes stored a row: `write` to `xd://mcp__ecomono_memory_mem_save` with a JSON body (observation 1) and the bare tool `mcp__ecomono_memory_mem_save` (observation 2). The `xd://` write fires `tool_call` for the outer `write`, then again with the inner name `mcp__ecomono_memory_mem_save` and the JSON body as input, before the outer `tool_result`. Skill previews observed: `ecomono-commit` "Ultra-compressed commit message generator.", `ecomono-tdd` "Write the failing check before the implementation." | The memory guard keys on the inner tool name; the `xd://` path-guard fallback was not needed. |
| 3, tiers | Confirmed, no fallback. A spawn with patterns `["sonnet"]` and a spawn that inherits (`["fakellm/fake-1"]`, `modelRole` null) both resolved the handler's `@task` through `modelRoles.task`. `task` ran as an async background job, so the mock parent had to call `wait` to collect it before the spawn event fired. | `before_subagent_spawn` returns the role; the smoke's spawn scenario scripts the `wait`. |
| 4, semantics | A throwing `tool_call` handler becomes a block (`Extension ... failed: ...`). A headless `confirm` returns false. The first block wins and a blocked call has no `tool_result`. A `tool_result` replacement of `content` with `isError` reaches the model. | The `safe()` wrapper, the fake-pi harness semantics, the read post-check (no ceiling fallback was taken). |

## Portability notes

- Only `opencode/cli.json` needs install-time patching (`/home/agustin` → `$HOME`): it's
  JSON and can't expand env vars. `memory.ts`'s hardcoded fallback was fixed at source to
  `${process.env.HOME}`.
- `opencode/plugins/` stays a writable real dir — opencode installs `node_modules`
  alongside the plugin sources at runtime.

## Owning the stack

Three dependencies were removed rather than maintained. Each removal is recorded because
each one looked load-bearing and was not.

### superpowers

14 skills, of which 6 were ever invoked here (~10 times total). It cost ~840 tok/turn of
skill listing plus a `SessionStart` hook injecting the whole `using-superpowers` body every
session — measured at a 868-token median and 5.6M token-turns of carry — to state a
skill-discovery rule `claude/CLAUDE.md` already carried. Pure duplication.

Four were rewritten from scratch as `ecomono-brainstorm`, `ecomono-plan`, `ecomono-tdd`
and `ecomono-debug`, at 480–600 tokens each against the plugin's 9–10KB originals.
`subagent-driven-development` was skipped because the orchestrator protocol already covers
it, and `executing-plans` because it is a self-declared fallback for harnesses without
sub-agents. `flake.nix` and `install.sh` now uninstall the plugin using the same retirement
pattern as the old engram plugin, so existing installs converge instead of keeping it.

The claim that superpowers "runs everything in one context" is false and worth recording,
because the ports inherit the opposite. `subagent-driven-development/SKILL.md:10`: *"They
should never inherit your session's context or history."* It was a hybrid — brainstorming
and planning inline, implementation and review isolated — and the four ports keep that
split and name it.

### The vendored SDD family

Fourteen skills under `skills/` were third-party work, not ours renamed: `license: MIT` or
`Apache-2.0` with `metadata.author: gentleman-programming`. Forked into `agent-skills/`
under the `ecomono-` prefix, then **rewritten from scratch** — see `NOTICE.md` for what is
and is not owed.

The rewrite dropped `openspec` entirely. It is the on-disk layout the `gentle-ai` binary
read natively; this repo adopted it for one cycle (port-engram) and dropped it in
`375654e`, the day that cycle archived. With it went the four-mode persistence matrix, the
whole Native SDD Dispatcher Guard, the `gentle-ai.sdd-status` schema, and every field that
existed only because artifacts used to be files.

Dropping it exposed a real gap: delta specs had nothing to be delta against, because
`openspec/specs/` had been the main-spec store. So `spec/{capability}` is now the
accumulated baseline, merged by archive. That makes the system cumulative rather than a
pile of per-change tickets — `verify` can check against the system's specified behaviour
rather than only the change in front of it.

It also introduced the one irreversible operation in the system. Of the four delta
operations, `ADDED` and `RENAMED` are safe and `REMOVED` already demands `Reason` and
`Migration`; only `MODIFIED` *replaces*, so a partially copied block silently deletes the
scenarios it omitted, and a memory upsert has no git behind it. Guarded in four places,
cheapest first: spec counts its own block at authoring time, verify re-checks before
archive runs, archive **blocks** rather than warns, and archive keeps
`spec/{capability}/prev` one revision deep. Volume still stops a merge even when counts
pass.

Measured result: 16,824 words of shared contracts and the two heaviest phases became
10,380, and the whole `agent-skills/` tree carries no upstream expression.

Upstream retired the family itself: gentle-ai v4.0.0 (2026-10-01,
https://github.com/Gentleman-Programming/gentle-ai/releases/tag/v4.0.0) removed SDD and
OpenSpec for ODD (Organic-Driven Development) — one tracker document per feature, work
classified by whether it can be resumed from the request plus `git diff`, a commit per
task, no archive. ecomono keeps SDD for now. Its use, by `~/.ecomono/memory.db` queried
2026-10-09, splits by project. This repo completed one cycle: port-engram, started
2026-07-24 and archived 2026-07-27 under the openspec layout the repo later dropped
(start: memory obs 177; archive: obs 194, git `da96143`); no proposal, spec or
apply-progress row for it reached memory. `sdd/explore/*` runs followed on 2026-08-19/20,
and the dominant artifact since August is the `review/{hash}` judgment receipt. Across
projects SDD is in real use: `crawlers` holds two archived cycles —
`sdd/idealista-crawler-fix` (archive-report 2026-07-22) and `sdd/audit-round-1`
(archive-report 2026-08-04; it merged seven baseline specs and shipped as chained PRs) —
and `mono_editor` holds `sdd/org-cycle` through apply-progress. An ODD port would leave
`claude/hooks/review-receipt-gate.sh` untouched, but would remove the receipt's other
reader — the `ecomono-sdd-archive` gate — and the post-design/post-apply judgment
triggers, which are SDD phases. Upstream's ODD prose kept changing after the release (lens
selection in `c563e698`, review triggers in `4c69c0ef`), so a port today is a port of a
draft. And commit-per-task cannot land: Claude Code's own git guidance commits only when
the user asks. Revisit when an upstream release's docs agree with its routing code. Any
replacement must keep spec accumulation through archive, which `crawlers` relies on, or
drop it as a stated decision.

### The gentle-ai binary

`gentle-ai skill-registry refresh` was its last live use. Its output is 50 lines — header,
sources, contract prose, a table of (name, description, scope, path), loading protocol — so
`claude/hooks/ecomono-skill-registry.js` reproduces it in ~180 lines with no dependencies
and a `--selftest` over the frontmatter parser, which caught a leading-space bug in folded
descriptions before it shipped.

Its other two subcommands were never reachable: `sdd-status` and `sdd-continue` read only
`openspec/changes/`, and the contract already routed the default store around them with a
documented manual fallback. Removing the binary degrades to the path that was already
being taken.

Gone with it: `nix/gentle-ai.nix`, the flake package output and `home.packages` entry, the
installer's binary fetch, `BIN_DIR`, `ECOMONO_SKIP_BINARIES`, and three now-unreachable
helpers in `lib/common.sh`. **This repo fetches no binaries.**

### The drift machine, closed

`opencode/opencode.json` embedded a hand-maintained 3,384-word copy of the orchestrator
protocol. The rewrite left it untouched, so on opencode the orchestrator still followed the
old protocol — shelling out to a deleted binary, offering artifact stores that no longer
existed, unaware of the baseline.

Fixed by deleting the duplication, not syncing it. The ten phase agents in the same file
already used a pointer, and the orchestrator has `read: true`, so it now points at the
protocol file the same way: 3,384 words to 116. This section had already named two copies
with nothing keeping them equal as the recurring failure here; that was the last one.

### What was worth taking from RDD

Upstream gentle-ai replaced its review control plane with **Receipt-Driven Development**:
review runs after the candidate exists, the candidate is a hash of the diff bytes, the
reviewer tier comes from risk evidence, and every delivery gate validates one immutable
receipt.

Most of it is Go — a CAS-locked authority store under `.git/gentle-ai/review-transactions/v3/`,
hash-bound state transitions, five delivery gates, an AST test asserting that any command
named in a refusal actually resolves the block. This repo fetches no binaries, so none of
that is portable. Ported as prose instead:

| Idea | Where it landed |
|---|---|
| Candidate freeze | `ecomono-judgment` hashes the diff before launching judges, re-checks at each later checkpoint the skill defines, discards the round if the bytes moved |
| Receipt | Written twice from one verdict: a file named by the hash under the git common directory, which is what a shell gate can read, and a `mem_save` at `review/{subject-hash}`, `type: decision`, which is what a later session can search |
| Gate validates the receipt | Two readers of one receipt: one of archive's four gates, fed the hash by the orchestrator because the archive agent has no `Bash`, and `claude/hooks/review-receipt-gate.sh` on `git push` / `gh pr create`, which recomputes the hash and reads the file copy. The second runs on Claude Code, OpenCode and omp — `opencode/plugins/review-receipt-gate.ts` and the omp extension (`omp/extensions/ecomono/index.ts`) shell out to the same script rather than porting it |
| Tier by evidence, not size | The pre-pr trigger rule, rewritten. Size went back to being the review workload guard's problem. `**/update/**` left the tier-4 evidence list on 2026-10-09 following upstream commit `c13d4b75`, which removed it (the pattern cost rounds and found nothing); self-updater code still trips the installer signal |

Deliberately not taken: the seven audit ledgers, the 36-journey friction bench, shadow
evaluation, the digest-pinned JSON contract mode, the v1/v2/v3 authority-root versioning,
and the `rdd-defect-workflow` skill — every one of them exists to make a *team's* migration
provable, and there is one operator here.

Declined once and then taken: the kill switch. While the gate lived only in the archive
phase's prose, upstream's `review mode disable` was ceremony here — the archive gate reuses
the partial-archive idiom, reporting unreviewed and letting the user decide, and one operator
who can decline *was* the kill switch. That reasoning expired the moment a hook could block
`git push`. It shipped as the `ecomono/review-mode` marker; see "What the port took, and what it
declined".

The upstream gap worth knowing: gentle-ai's own `sdd-archive` prose still hard-required
`reviewGate.result: allow` while its native gate already allowed (the upstream file was
deleted with SDD at v4.0.0). Prose and code disagreeing is the failure this document keeps
returning to. The gate ported here is the code's behaviour, not the prose's.

### Why there is no check for the Key Learnings convention

Every delegated agent is supposed to close with a `## Key Learnings` section. The 10
`ecomono-sdd-*` phase agents do not duplicate the wording: each one's `claude/agents/*.md`
says "per the same §D" and its `opencode.json` prompt just points at that phase's
`SKILL.md`, which in turn references `sdd-phase-common.md` §D — one shared source. The
convention *is* duplicated, verbatim, in the seven agents outside that group —
`ecomono-judge-a`, `ecomono-judge-b`, `ecomono-judge-fix`, and `ecomono-r1`–`r4` — each of
which carries the same paragraph both in `claude/agents/*.md` and again in its
`opencode.json` prompt string, with nothing keeping the two copies equal. `ecomono-judge-fix`
shipped without it and nobody noticed, which is the usual argument for a drift check. One
was written, and it was deleted four review rounds later.

It kept passing while the instruction was absent. Each round closed one bypass and the next
round found another shape:

| Round | How it passed with no instruction |
|---|---|
| 1 | A thin opencode prompt was exempted by matching the wording "read your skill file at", without ever opening the file it named. `ecomono-sdd-onboard` was a live case — its SKILL.md had no instruction and no `sdd-phase-common.md` reference |
| 2 | The exemption resolved the path, but the match was `key[ _]learnings` anywhere in the text: a passing prose mention counted |
| 3 | Fences were stripped, so the match moved to a `~~~` fence, or an unterminated ``` fence the stripper's paired regex never saw |
| 4 | A sentence that *denies* the convention — "this phase does not emit `key_learnings`" — satisfies the anchor. So does a table cell documenting another agent, and an HTML comment |

The last two have no syntactic fix. "Does this file carry a live closing instruction" is a
question about what a sentence means, and every hardening pass answered a different,
narrower question that a new shape then walked around. The check also failed in the other
direction: an unterminated fence early in a file pairs with the next closing fence and
swallows a genuine instruction, reporting drift on a compliant agent.

So the convention is documented in `sdd-phase-common.md` §D and enforced by nothing. That is
a worse guarantee than a working check and a better one than a check that reports `ok` while
the thing it guards is missing — which is the failure mode this document names over and over,
and which the check reproduced four times in a row.

The distinction worth keeping: `check-persona-drift.sh` diffs two persona blocks as sets of
lines and fails on any difference not listed as deliberate — purely syntactic, no judgment
about what either block means. Most of `check-gate-drift.sh` has that same shape: it counts
`###` gate titles in the skill file and confirms each one is also named in the agent's gate
list, and that the spelled-out count agrees across three files. One of its checks did not —
whether the two `/ecomono-sdd-archive` command files forward the subject hash was a bare
`grep -qF 'SUBJECT HASH'`, presence-only, the same shape that failed for key-learnings four
times. It never drifted into a false pass, but nothing about it ruled that out.

**That question is now decided, and the answer was to add the comparison rather than sharpen
the presence check.** Sharpening it would have meant a more specific pattern, which is how the
buried checks died: each round adds one more pattern and the question stays "what does this
sentence mean". What was available instead is a genuine two-artifact comparison nobody had
taken: five files produce or consume that carrier, and they must AGREE on how it is spelled. The
check now collects every carrier-shaped token across all five and requires exactly one distinct
value. A renamed carrier feeds the gate nothing while each file remains individually fine, and
that is precisely what per-file presence cannot see.

The direction is the one this document already argued for under `check-hook-install-drift.sh`:
there is no per-file expectation to forget, so a file that introduces a second spelling ADDS a
variant and fails loudly rather than passing quietly.

The two checks stay, and the division between them is narrower than it first looks. **Presence
requires the literal in each of all five files** — not in two of them; the old two-file loop was
folded into the five-file one, because a rename that drops the literal from the skill, the agent
or the orchestrator starves the gate exactly as silently as one in a command file. The census
owns exactly one thing presence cannot see: a second spelling **ADDED** while the literal stays
intact, where every file read alone is still fine. That distinction is load-bearing and was
measured, not reasoned — deleting the census leaves every fixture green except the one written
for it. A rename, by contrast, is caught by both.

The census's reach is narrower than "a second spelling", and the narrowing is forced rather than
chosen. It is case-sensitive and knows only space, underscore and hyphen as the separator, so
`subject_hash`, `SUBJECT.HASH`, `SubjectHash` or a non-breaking space between the words are all
invisible — two judges reproduced three such escapes against the shipped check. Case-insensitivity
is not the fix: every one of the five files already uses the lowercase form in ordinary prose,
about the `review/{subject-hash}` memory key rather than about the carrier, so an `-i` census
finds several distinct spellings on a clean tree and refuses it — verified by mutation, which
breaks the baseline fixture. Two versions of this sentence carried counts instead, both labelled
measured and both wrong, which is why it now carries none: the command that answers it is in the
check's own comment. Separating the carrier token from prose about the
same concept is a question about meaning — the shape buried twice above. So the boundary is stated
in the check and pinned by a fixture that asserts the lowercase addition PASSES, which is the only
way a ceiling stays honest as the files around it change.

An earlier version of this paragraph got that wrong in the direction that costs the most: it
described the two-file split the fix had just deleted, and attached "only the new check can fail"
to the renamed-carrier fixture instead of the added-spelling one. Both judges reproduced it.
Recorded rather than quietly corrected, because the failure mode is specific: this document is
what a maintainer reads before deciding the presence loop only needs two files, and narrowing it
back on the strength of that sentence would have reopened the exposure the round before it fixed.

Writing it produced one instance of this document's own recurring defect, caught by running the
fixture rather than by reading: the new check's comment claimed a consistent rename would still
pass, since the contract is internal agreement rather than a name. The fixture said otherwise —
the pre-existing presence check hardcodes the literal, so a full rename fails on both checks at
once. The comment was corrected to match. The prose was wrong for about four minutes, which is
the shortest such interval recorded here, and only because a fixture existed to disagree with it.

### What the port took, and what it declined

Measured against the five ideas named above as RDD's irreducible core. The heading used to say
"still owes" and the sentence here used to count the rows — two shipped, one declined, two
missing. The count was wrong by the time anyone read it, and this document has already deleted
hand-maintained tallies for rotting the same way — a count of them would be one more, and a judge
asked for evidence of the number that used to stand here and could not confirm it, which settles
the point better than any figure would. It is gone rather than corrected. The
rows say what each idea's state is; counting them is the reader's business.

| Idea | State |
|---|---|
| Candidate freeze, bound to a hash of the reviewed bytes | shipped |
| Reviewer tier from risk evidence, not diff size | shipped |
| A kill switch that is structurally absent when off | shipped, once the gate became a hook that can actually block — the `ecomono/review-mode` marker |
| A refusal may name a command only if running it resolves the block | followed by the push gate's refusal, asserted by its test on Claude Code and on opencode; omp runs the same script, and its smoke checks only that the refusal reaches the model. Not enforced anywhere as a rule, and deliberately not: upstream's version is an AST test over refusal strings, which is a question about what a sentence means — the shape this document has already buried twice |
| One receipt validated identically at **every** delivery gate | **shipped at every boundary that delivers, and declined at the rest.** `pre-push` and `pre-pr` are two of upstream's five and are the only two ways bytes leave this machine; archive is this repo's own boundary and not one of the five. `post-apply`, `pre-commit` and `release` have no reader and will not get one — the reasons are below and they are properties of those boundaries, not work left over |

Upstream validates a receipt at `post-apply`, `pre-commit`, `pre-push`, `pre-pr` and
`release`. The port originally checked one of those, in the archive phase, which meant the
receipt mattered only if someone ran `/ecomono-sdd-archive` — an ordinary commit and push
consulted nothing, and the nine commits that built and reviewed the mechanism were themselves
pushed without the gate ever firing.

**The cause was a design decision, recorded here as a mistake.** The receipt was made a
`mem_save` observation, which was the lazy choice and cost no new storage. But the memory
store is reachable only through MCP tools inside an agent session, and the only surface in
this repo that can actually block a delivery is `claude/hooks/`, which is shell. A shell hook
cannot read `review/{hash}`. Upstream's gates work because its receipt is a file under
`.git/gentle-ai/review-transactions/v3/`. That difference was noted while planning the port
and then designed away, which put the receipt out of reach of the one thing that could
enforce it.

**Both halves now exist.** `ecomono-judgment` writes the verdict twice, and
`claude/hooks/review-receipt-gate.sh` reads the file copy on `git push`, `gh pr create` and `glab mr create`.

The file is `$(git rev-parse --git-common-dir)/ecomono/receipts/{subject-hash}`, first line
the verdict token alone, so the gate reads one line and refuses on anything but `APPROVED` —
an `ESCALATED` receipt blocks rather than passes. It sits under the git directory rather than
in the work tree because the subject hash covers `git diff <merge-base>`: a receipt written
beside the reviewed code would alter the bytes it certifies as it was written.
`--git-common-dir` rather than `--git-dir` keeps one receipt visible from every worktree,
since the reviewed bytes do not change per worktree.

The gate recomputes the hash with the skill's formula, unchanged. The skill resolves the base
branch by judgment and a hook cannot, so the gate tries every plausible base —
`@{upstream}`, `origin/HEAD`, `origin/master`, `origin/main`, `master`, `main` — and accepts a
receipt matching any of them. This is the one place the port deliberately widens rather than
duplicates: two independent derivations of one hash that can disagree is a defect this repo
has already shipped once, and a wrong base simply produces a hash no receipt was ever written
under. The empty-diff hash `e3b0c44298fc` is skipped rather than matched, closing the skeleton
key the freeze guards already refuse to create.

Widening is not symmetric, which is why `git config ecomono.reviewBase` exists. A base that
resolves but is *wrong* — a stale local `master` in a repo whose real base is `develop` —
produces a hash nobody signed and denies a delivery holding a perfectly good receipt, and
re-running the review does not help, because the skill keeps writing the receipt under the
base it correctly resolved. It was found by a judge who reproduced the lockout rather than
reasoning about it.

Configuring `ecomono.reviewBase` still makes the gate use that branch alone for the CANDIDATE
list, but it is no longer the only base the gate ever consults. The recorded-base loop below
reads a receipt's own `base:` line regardless of what `ecomono.reviewBase` says or whether it
resolves at all, so a receipt recording the real base is honoured even when the setting names a
branch that does not resolve, and even when a stale local `master` would otherwise shadow the
real base. That is not the weakening it sounds like: the recorded-base path cannot admit
unreviewed bytes, because the diff still has to hash to the NAME of an APPROVED receipt, so all
it removes is a FALSE REFUSAL — the exact failure `ecomono.reviewBase` was introduced to fix. A
judge reproduced both shapes by hand.

Two states that look alike are kept apart. No base resolves at all — a repo on `develop`
before its first `push -u`, which is ordinary — means the gate cannot tell what is being
delivered, so it asks and names the config that fixes it. A base that resolves with an empty
diff means there is nothing under review, so it allows. Collapsing those two into one silent
allow would make "the gate could not run" indistinguishable from "the review passed", which
is the failure this whole mechanism exists to prevent.

A base that *moves* is a different question from a base that is wrong, and upstream shipped a
fix for it — "pre-PR review binds to the merge base and tolerates a compatible base advance",
v2.4.0-rc.3. It reads as a hole here too, and this repo's own history looks like evidence for
one: a review round's freeze stopped reproducing mid-round when `origin/master` advanced while
not a byte moved. Measured before building anything, the framing was wrong in two of its three
shapes:

| The base gains | Subject hash | Gate today |
|---|---|---|
| unrelated commits | unchanged | already immune |
| all of the reviewed work | the empty-diff constant | already skipped as nothing under review |
| **part** of the reviewed work | moves | refuses a receipt nobody invalidated |

The immunity is not a precaution anyone took, it is what `git merge-base` means: it answers the
fork point, and a commit that is not an ancestor of `HEAD` does not move it. So the shape that
cost this repo a review round — the base absorbing *everything* — lands in the branch that
allows, and the shape upstream describes for unrelated advances never moved the hash to begin
with. Both are now pinned in `test-review-receipt-gate.sh`, because a property the gate depends
on silently is one a later change to the formula can take away: swap the gate's
`git diff "$mb"` for `git diff "$ref"` and the assertion flips.

What is real is partial absorption, and reaching it takes a partial delivery — pushing
`work~1:master`, or an upstream merge of some of the commits. That one is closed. The receipt now
records `base:`, the full 40-hex merge-base the hash was computed against, and when no candidate
base produces an APPROVED receipt the gate asks the RECEIPTS which base they were written against
and re-derives the hash from that.

The property that keeps this from being a second, weaker door is that the recorded base is a
**hint, never an authority**. It is consumed exactly as a candidate ref is: diff, hash, then look
the receipt up BY NAME and check its verdict. A receipt cannot approve bytes by naming a
convenient base, because the diff still has to hash to the name of an APPROVED receipt, and any
byte that moved since the review changes it. Reading a base out of the body did move a contract
into the one part of the file that previously carried none, which is why every way it could become
an allow is a fixture rather than an argument, and why each fixture was mutation-checked:

| Guard | Mutation | What flips |
|---|---|---|
| Look the receipt up by name, check its verdict | drop both | wrong-name, moved-bytes and escalated cases all pass |
| `APPROVED` on the re-derived receipt | drop it | an ESCALATED receipt starts delivering |
| Skip `EMPTY_DIFF_HASH` | drop it | a receipt named `e3b0c44298fc` recording `HEAD` re-derives to its own name on any clean tree in any repo — the skeleton key in its purest form |
| Base is exactly 40 lowercase hex | accept anything | `base: work~2` is honoured, and a rev expression names a different commit after one more commit lands |

The 40-hex rule needed a fixture built for it. Feeding it `HEAD`, `master`, `--upstream`,
`$(touch /dev/null)` and forty zeros proves only that nothing crashes: none of them reproduce a
receipt name, so the case passes with the validation deleted. What makes it load-bearing is a
value that resolves to *exactly the reviewed commit* and is still refused — `work~2` — because
that is the one shape where being forgiving would work today and be wrong tomorrow.

One guard was written and then deleted on the same evidence. A `git rev-parse --verify` on the
recorded base flipped nothing when removed — but not because a bad value always fails `git diff`.
A 40-hex string can name a TREE object, and `git diff <tree-id>` succeeds (git's own empty-tree
id, `4b825dc642cb6eb9a060e54bf8d69288fbee4904`, is valid in every repository without being
stored, and diffs every file as newly added); only a 40-hex BLOB id fails `git diff` with a usage
error. The guard is redundant because `git rev-parse --verify` accepts tree objects too, so it
would not have caught the case `git diff` also lets through. Not exploitable either way:
reaching `exit 0` still needs an APPROVED receipt named after the hash of that tree's diff, the
same receipts-directory write access that already lets anyone forge the exact target receipt
directly — a pre-existing boundary this change does not move. Redundant, measured, gone — one
fewer subprocess per base.

The cost is one `git diff` per DISTINCT recorded base, paid whenever the candidate loop did not
already exit approved — a delivery it refused, and also the case where no candidate base resolved
at all, where there was nothing to refuse. The happy path never reaches it. The narrower claim,
"only on a delivery the candidate loop already refused", stood in this paragraph for one round
after being corrected in the hook's own comment, and both judges caught the two files disagreeing:
a prose fix applied to one description of a mechanism is not applied to its duplicate by
construction. It is deliberately not capped: a cap would
silently drop the receipt that matches and refuse a reviewed delivery, which is the asymmetry the
base handling avoids everywhere else. And the refusal text still lists only the candidate hashes,
not the re-derived ones — an operator who lands there sees the bases the gate guessed and not the
ones its receipts named. Left that way to keep the refusal's single claim true rather than to make
it complete; appending them is the upgrade path if it ever confuses anyone.

Recorded so the next scan starts from here: upstream at v2.4.0-rc.3 was compared against this
port, and base advance was the only applicable item in two minor releases. Everything else since
v2.2.4 is the negotiated Go-CLI contract this port deliberately does not have — STATUS forecasts,
reset/rescope exits, provider-defect handoff, abandon authorization versioning, authority-graph
repair — plus Codex and Windows support, neither of which is a runtime here.

The hook is registered with a bare `Bash` matcher and no `if:` clause, unlike
`check-diff-size.sh`. Measured against a live `claude -p --settings`: an `if:` clause splits
the command on shell control operators and matches each simple command's own program, so
`bash -c "git push"` never reaches the hook and neither does `git  push` with two spaces. A
filter that silently drops the deliveries the gate exists for is worse than running on every
`Bash` call, which `secret-access-gate.sh` already does. The same probe confirmed that
`permissionDecision: "deny"` is honored under `bypassPermissions`, which only `"ask"` had been
measured for before.

The release valve took three rounds to get right, and each correction came from a judge
reproducing the failure rather than arguing it. As an unanchored substring it was defeated by
a legal branch name: `git push origin HEAD:refs/heads/x-ECOMONO_ALLOW_UNREVIEWED_PUSH=1`
disarmed the gate with no malice and no contrivance. Anchored to a leading assignment but
matched on the raw command, it then refused the ` cmd` habit that keeps a line out of shell
history — the override the refusal text itself recommends. And anchored with a trailing
wildcard, `ECOMONO_ALLOW_UNREVIEWED_PUSH=1 echo hi && git push` let an arbitrary unreviewed
push through: the assignment authorised a command it was not attached to, one that in real
shell semantics never sees the variable at all. Closing that with a chaining check left one
more: `ECOMONO_ALLOW_UNREVIEWED_PUSH=1 $(git push somewhere) git push` contains none of `&`,
`;`, `|` or a newline, and the shell runs what is inside the substitution while building the
argv. Closing *that* broke `gh pr create --body "$(cat <<'EOF' … EOF)"` — the idiom this
repo's own instructions call canonical — because the scan cannot tell a chain operator from
the same byte inside a quoted argument.

**So the single-command enforcement was deleted rather than fixed again.** Four rounds found
four shapes of one three-line check, each after the previous fix, and the fourth was refusing
ordinary commands while still admitting shapes nobody had listed. "Is this one command" is a
question about shell grammar; a substring scan cannot answer it, and every partial answer cost
either a delivery or a false refusal.

The override now authorises the whole command line — every delivery chained into the same tool
call, not one. The first version of this paragraph justified that with "whoever types the
prefix already typed the rest of the line", and the next round's judges both refused it: the
Bash tool call is composed by the agent, and no hook can tell an operator's line from one the
agent extended. The justification was wrong; the decision survives it. This gates forgetting,
not intent, and an agent set on bypassing writes the bare prefix — one token shorter than any
chain it could hide behind. A narrower override buys the appearance of safety at the price of
refusing ordinary commands. What survives is the check that answers a question about text: does
the line begin with the assignment. That stops a ref name carrying the string from disarming
the gate, which is a real accident rather than a hypothetical one.

The lesson is the same one this document keeps recording, in a new place: a check whose
question is about meaning rather than about bytes will keep passing for the wrong reason. The
key-learnings check was deleted for it after four rounds. This one was cut down to the part
that is syntactic, which is the version that survives.

Delivery detection went the other way — it got more precise, because there the question really
is syntactic. `git push` as a contiguous substring missed `git -C path push`, `git -c k=v push`,
`git --no-pager push` and `gh -R owner/repo pr create`: ordinary invocations, silently allowed,
no deny and no `ask`. The first two are the shape this hook's own test fixtures use to drive
git, and four rounds of judges read past it. The match is now token-level — find `git` or `gh`,
skip global flags, compare the subcommand — after normalising whitespace and dropping quote
characters, since `bash -c "git push"` otherwise tokenises as `"git`. `git` aliases are
resolved too, because `alias.p = push` is a habit rather than an evasion: chains are followed
(`aa` → `bb` → `push` really does push) and the value is whitespace-normalised, since a tab
after `push` slipped past a space-padded match.

Tokenising cost one regression on the way, and it is the most instructive thing in this
section. Trading the substring match for token equality closed `git -C path push` and opened
`git push;` — a semicolon glued to the verb keeps `push;` inside the token, and `push;` does not
equal `push`. So did `git push|tee log`, `git push&` and `(cd r && git push)`. The shape it
broke is more common than the shape it fixed, it was a plainly written delivery rather than
anything the ceiling covers, and two full rounds of judges reviewed that code against a
criterion that named this exact class before a third found it. The fix is to give shell control
characters their own token before splitting, which is what the shell does. The lesson is that
replacing a blunt check with a precise one is a change of failure modes, not an improvement,
until the new modes have been looked for as hard as the old ones were.

The alias lookup sits **after** the marker check, not in the token scan. In the scan it fired on
every `git status`, `git log` and `git add` in every repository the hook is installed in, armed
or not — one subprocess on the most common commands in a session, to answer a question only an
armed repository asks. Both judges measured it. The cost claim in the hook now states each tier
exactly, and a test with a `git` shim counts the invocations rather than trusting the sentence.

**And there the precision stops, deliberately.** Each round found one more shape: substring,
then flags, then quotes, then aliases, then `git${IFS}push`. `$(echo git push)`, a
backslash-escaped `gi\t push`, a parameter expansion that only becomes a separator at run time,
a `gh` alias, a wrapper script — all still pass. What the last three have in common is the whole
answer: the hook reads `.tool_input.command` **before** the shell expands it, so anything that
becomes a delivery during expansion is invisible by construction. That is a boundary, not a
backlog. A text scanner reasoning about what a string will *do* is the same shape as the
key-learnings check this document buried: a question about meaning wearing the clothes of a
syntactic test. The ceiling is written into the hook, naming what is not caught, so the next
reader inherits the boundary rather than the illusion. What changes it is the resolved argv from
a PostToolUse audit, or CI. A sixth pattern does not.

The normalisation carries one thing that is easy to get backwards, and both judges caught the
comment claiming otherwise: `read -ra` already collapses runs of spaces and tabs, so `tr -s` is
not what makes `git  push` work. What it buys is the whitespace bash does not split on — a
carriage return between the two words leaves one token, and one token matches nothing. The
comment now says that, and the CR case is pinned in the test rather than asserted in prose.

One more silent allow came from the same family. `git diff | sha256sum` writes nothing when
the diff fails, and hashing nothing produces exactly the empty-diff constant, which the loop
skips — so a partial clone that cannot serve a blob landed in "nothing under review" and the
push went through. The diff now goes to a file so its exit status is readable, and a failure
asks rather than allowing. Three states that look alike, kept apart: no base resolves, the diff
cannot be computed, and there is genuinely nothing to review.

**The kill switch stopped being ceremony at that point, so it shipped.** It was declined while
the gate lived in prose, because an operator who could simply not invoke it *was* the kill
switch. A hook that blocks `git push` is a different object. Review mode is armed per
repository by an `ecomono/review-mode` marker beside the receipts, and with the marker absent
the gate exits before it computes a hash or reads a receipt — structurally off, nothing to
bypass, which is the property upstream's `review mode disable` has and a config flag does not.
It is not literally inert: a push command in an unarmed repository still pays `jq` and two
`git rev-parse` calls before reaching the marker check, which is the honest version of the
claim. That default also keeps a globally-installed hook from arming every repository the user
owns, which is the fastest way to get a gate deleted. `ECOMONO_ALLOW_UNREVIEWED_PUSH=1`, in
the environment or as a leading prefix on the command, stands it down for one delivery without
disarming the repo.

One convention was broken deliberately. Every other hook here fails **open** on a malformed
payload or a missing `jq`, and this one does too — extended to a missing `sha256sum` and to an
unresolvable base branch. A gate that fails open is not a gate, but a review gate that fails
closed on a malformed hook payload leaves the operator unable to push the fix for the hook.
The tradeoff costs nothing in real enforcement, since anything that can empty `PATH` can also
set the release valve; a client-side hook was never protection against intent. It is recorded
in an `ecomono:` comment in the gate, as this document argued it should be.

**And for its first days none of it ran.** The gate was written, reviewed across four rounds
and a 4R pass, armed with a marker, and watched refusing a push — by invoking the script by hand.
Its hook was never in the live `~/.claude/settings.json`. A real `git push` went straight through
an armed repository while this document claimed the mechanism worked.

The cause is a seam nobody was watching. `claude/settings.template.json` is the source of truth
for which hooks exist, but it is only ever a SEED: `install.sh` writes it once and then refuses
to touch it, because Claude Code rewrites that file at runtime, and `flake.nix` declines to
manage it for the same reason. Both refusals are correct. Together they mean a hook added to the
template after a machine was set up reaches that machine never, silently — the template declares
eight hook registrations across seven distinct scripts (`check-diff-size.sh` is registered twice,
once per `if:` condition), the live file had seven, and nothing compared them.

The unit matters and cost two corrections to settle. The check counts REGISTRATIONS, because a
registration is what decides whether a hook fires: two entries naming one script under different
`if:` conditions are two gates, and losing one is a real loss. An earlier version keyed on the
script alone, reported seven where the template has eight, and — measured, not supposed — printed
`ok` after one of the `check-diff-size.sh` pair was deleted from the live file. Whatever the
settings file uses to decide whether a hook runs belongs in the key; anything left out is a
dimension along which the check will certify a gate that is not there.

The lesson is not "check your config". It is that **verifying a mechanism is not verifying its
wiring**, and the two are easy to confuse precisely when the mechanism is elaborate enough to be
worth verifying. Every test written for this gate was real and passed; the marker file sat next
to real receipts; the refusal text was correct. All of it described a gate that was not
installed. A marker that reads as protection while providing none is worse than no marker,
because it retires the question.

`check-hook-install-drift.sh` closes the seam by comparing REGISTRATIONS — the
`(event, matcher, if, script)` keys the template declares against the keys the live settings
register, with the script taken from executable position and only `type: "command"` entries
counted. It skips when there is no live file, since a fresh clone and CI both legitimately have
none — a silent pass on the machine least likely to need it, which is the honest tradeoff for a
check about an installed machine drifting from its source.

That sentence described a flat set of script names for two commits after the check stopped
working that way, sitting two paragraphs below the correction that replaced it. Both judges
caught it. Worth naming because it is the failure this section is *about*, committed inside the
account of it: a document describing a mechanism it no longer has.

**Round after round of one mistake, and the fix was to stop making the mistake possible.**
Judges kept finding ways this check printed `ok` while a declared hook was not running: wrong
event, wrong matcher, a name inside a disabling comment, the two kill switches, a lost `if:`
variant, a non-`command` type with a stale command string, an interpreter flag mistaken for the
script, a quoted path with a space collapsing two scripts into one key, an `args` exec-form entry
invisible on both sides. Each round's fix exposed the next.

That list used to carry a count, and the count was wrong three times — once miscounted, once
padded with an item that had never actually failed, once attributing more of them to the
tokenizer than the history supports. It is gone rather than corrected a fourth time. A tally
maintained by hand in prose is the same object as a key maintained by hand in code: it rots
quietly, and the only reason anyone noticed either was a reviewer going to the source. `git log
-p` on the check is the derived version.

The first two designs both picked fields by hand — a script basename, then
`(event, matcher, if, script)`. Under a hand-picked key, **forgetting a field produces a false
pass**, and the ways to forget are as open-ended as the schema. Almost every one was found by
someone else, which settles whether "we have them all now" was ever a reasonable thing to
believe.

So the key became the whole hook entry, minus a two-name ignore list for `statusMessage` and
`timeout`. Every field is compared because no field is chosen — `type`, `if`, `args`, `once`, and
whatever the next release adds. The failure mode inverts with it: an unmodelled difference now
reports drift, which is noisy and visible, instead of certifying a gate that is not there.
Verified rather than argued — fixtures for `args` and `once` fail correctly with no rule in the
check handling either field. (The first version of this sentence said the names appeared nowhere
in the check, which was false: its comments name both. Naming an effect is not implementing it,
and a judge caught the claim in three files at once.)

It also deleted the tokenizer. "Which token is the script" is a question about shell grammar, and
several of the defects lived in the `str.split` that answered it. This document already carried
that lesson for the review-receipt gate's own delivery scan, one section up, and the lesson did
not transfer until the same bill arrived twice.

**The general form, which is the part worth carrying to the next check:** when a comparison must
model something open-ended, choose the direction where omissions are loud. A key of chosen fields
fails silently and needs a reviewer to notice each gap; a key of everything fails noisily and
needs an explicit, visible exception per thing you decide not to care about. The second is worse
to read and better to trust.

The check is worth keeping despite the history. A judge measured the alternative,
`claude -p --include-hook-events`, which is real ground truth but costs a model turn, needs auth,
is non-deterministic, and this repo has no CI to put it in. What is shipped makes the smaller
claim honestly: declared equals registered, never "will run" — and the header said "running" for
two commits before a judge caught it, which is the same overclaim in the file that exists to
argue against it.

The same seam had two more instances, found by a judge asked to sweep for them rather than by
anyone noticing. `install.sh` and `flake.nix` both registered the `context7` MCP server on
absence alone, and `install.sh` did the same for `ecomono-memory` — while `flake.nix` already
implemented reconcile-on-drift for `ecomono-memory` a few lines above, having reasoned out the
exact failure for that one and not looked sideways. Registering on absence means a bumped version
pin, or a moved bundle path, reaches a machine that already registered once: never.

`lib/mcp.sh` holds the one implementation. `lib/common.sh` sources it for `install.sh`, and
`flake.nix`'s activation script sources it too, by the same `${./path}` inlining it already used
for the memory bundle. Its own file rather than living in `common.sh` because that sets
`set -euo pipefail`, which a home-manager activation script must not inherit.

**The first version of this fix was the bug it was closing.** It added a helper AND left a
separate inline copy in the flake, so one intent had three implementations and the pinned version
string lived in three files — in a repo with four drift-checkers, answering a duplication bug with
more duplication. The copies had already diverged inside that single commit: the helper compared
`Command` and `Args`, the flake's copy compared only `Args`, so a launcher swapped from `npx` to
`bunx` was invisible on NixOS. No test caught it; a judge did, by mutation.

Two measurements shaped what the helper does, and both contradicted a plausible guess.
`claude mcp add` **refuses an existing name in the same scope** — exit 1, entry unchanged — so
reconciling really does need remove-then-add; a judge had reasoned from the config file's shape
that `add` was an upsert and the `remove` bought nothing, and it does not. The second correction
came the round after: the same judge said `mcp add` could not express `-e/--env` or `-H/--header`,
which is false — those flags exist and `mcp get` prints their values back in plaintext. What
cannot carry them is the helper's own signature, `ensure_mcp <name> <command> [args...]`, which
never parses a flag. OAuth secrets and a per-entry `Timeout:` are out of reach either way.

So it refuses to touch anything that is not a plain stdio entry. **That refusal started as a
denylist and had to become an allowlist**, which is the third time this document records the same
correction. Listing the shapes to reject — an `Environment:` block, a non-stdio `Type:` — meant a
shape nobody thought of fell through to the destructive path, and a judge found one immediately:
a claude.ai-scope connector prints only `Scope:` and `Status:`, no Command, no Args, no Type, no
Environment. Empty command, empty args, nothing to trigger a refusal, straight to remove-then-add.
Listing what to ACCEPT — stdio transport, a command present, nothing extra — makes the forgotten
shape a needless refusal instead of a silent clobber.

The fixtures for that took two attempts, and the failed one is worth keeping. The first pair of
cases exercised entries that failed *both* allowlist conditions, so cutting either guard alone
left them passing and a mutation pass reported nothing. Isolating a guard needs a fixture that
differs from a valid entry in exactly that one field. The same round also found the stubs had
never carried `Type: stdio` at all, which is in every real `claude mcp get` — a stub easier to
satisfy than reality proves nothing about reality.

The other thing worth keeping is how the flake's version failed. It grepped for a wanted string
beginning with `-y`, which grep read as a flag; the check failed every time and re-registered on
every activation. **`bash -n` passed it. `nix eval` passed it. `nix flake check` passed it.** What
caught it was rendering the activation script and running the block against a stubbed `claude` —
one line of output. Syntax-checking generated shell proves the shell parses and nothing else, and
that file's embedded bash is executed by no test in this repo. Sourcing the shared helper is what
finally gave it coverage, since the helper has fixtures.

**Two more rounds found two more dimensions, and the second one was the method, not the code.**

`claude mcp get` and `claude mcp remove` resolve a name across user, local AND project scope, so
an unscoped remove is decided by the invoking shell's cwd. With the same name in a project's
`.mcp.json` and in user scope, a bare remove refuses with "exists in multiple scopes", `|| true`
swallows it, the following `add` fails as "already exists", and the stale pin survives — the
feature silently doing nothing, which is the bug it exists to close. `-s user` fixes it.

Then the round after found the same raw call twice more, in the same two files, cleaning up the
old `engram` registration — never routed through the hardened helper because nobody grepped for
other callers of the primitive. A bare remove there deletes a team's committed `.mcp.json` entry,
and `engram` is a name this repo itself used until recently. There is a `remove_mcp` now and no
raw call left to forget: **hardening one path is not hardening an operation.**

The method failure is worth more than either. A round-3 commit recorded that the destructive
project-scope path "could not be reproduced" — a project entry printed only `Scope:` and
`Status:`, so the allowlist refused it before any remove. That was measured, and it was wrong: the
fixture hand-wrote `.mcp.json`, and an entry created the ordinary way, `claude mcp add --scope
project`, prints the full `Type:`/`Command:`/`Args:` shape and passes the allowlist. Two judges in
the following round then contradicted each other about it — one repeating the hand-written result,
one finding the CLI-created one — and the tiebreak was running it here. **A fixture built the way
that happens to be safe is not evidence of safety**, and "I could not reproduce it" is a claim
about the fixture at least as much as about the code.

The test harness had the same shape of bug. It isolated by setting `HOME`, and `CLAUDE_CONFIG_DIR`
overrides `HOME` entirely for where Claude Code stores state — so running the suite with that
variable set wrote a real `context7` entry into the operator's own config. Zero before, one after.
The file whose header promises `$HOME` is never touched was mutating live state, and only for
operators who use a documented feature of the CLI it drives. Its "vacuity guard" was also dead: a
plain `( … )` subshell inherits every function the parent already sourced, so re-sourcing inside
one proved nothing until it became a `bash -c`.

Four rounds, four dimensions nobody had looked at — entry shape, transport and hook type, scope,
and the harness's own isolation. The honest summary is not that the code converged; it is that
**each round's fix was correct and each round's confidence was not.** What bounds this is not more
guards but a smaller claim: a reconciler that mutates an operator's configuration earns a review
per dimension it touches, and the alternative — print the mismatch and let the operator run one
command — was on the table from the first round and still is.

What is declined rather than unbuilt: `post-apply`, `pre-commit` and `release` have no reader,
and each is refused for a reason that belongs to the boundary rather than to the schedule.

These names are also used by `sdd-orchestrator.md`'s trigger table, for something else, and the
overlap is only partial — stating it precisely because the first version of this paragraph
flattened it and a judge caught the flattening. There, `post-apply` is where the table says to
strongly consider `ecomono-judgment`, which is the only thing in this repo that WRITES a receipt.
`pre-commit` is not that: the table pairs it with `pre-push` under one cheap advisory lens
(`ecomono-r2-readability`), and a single lens produces no receipt at all. So for `post-apply` the
two uses genuinely differ — advising that a receipt be written there says nothing about whether a
gate should read one — and for `pre-commit` there is no second use to reconcile.

`post-apply` cannot work here. The receipt certifies a hash of the bytes apply has just written,
so at that boundary the thing being checked is younger than the check — there is nothing a
receipt could have been written under yet. Upstream reaches it because its receipt is minted by a
Go binary inside the same transaction; a gate that reads a file written by a later review cannot.

`pre-commit` buys no coverage. The hash covers `git diff <merge-base>` against the WORKING TREE,
so committing reviewed bytes does not move it — pinned as a test case — which means a commit gate
would never catch a delivery that `pre-push` does not already catch. What it would add is a
demand to review before every intermediate commit, since a commit of NEW bytes is a new hash with
no receipt. That trades the whole value of local, revisable commits for nothing: a commit
delivers nowhere.

`release` does not exist here at all.

Between them, `pre-push` and `pre-pr` are the only two ways bytes leave this machine, and both
validate. The port is closed on this idea, not partially done.

**The gate now runs on Claude Code, OpenCode and omp, from one implementation.**
`opencode/plugins/review-receipt-gate.ts` intercepts the `shell` tool and shells out to
`~/.claude/hooks/review-receipt-gate.sh` with the same `{"tool_input":{"command":…}}` payload
Claude Code feeds it, then translates the one JSON object it prints. Until it existed, a push
from opencode was ungated even in an armed repository. The omp extension
(`omp/extensions/ecomono/index.ts`) runs the same script on `bash` and on the `github` tool's
`pr_create` and `pr_push`.

Shelling out rather than porting is the same rule that shaped the hash: two independent
derivations of one answer that can disagree is a defect this repo has already shipped once. A
TypeScript rewrite would be a second copy of the hash formula, the base-branch candidate list,
the token-level detector, the alias chase and the release valve — five things kept equal to a
shell script by nothing but attention, and it would inherit six rounds of prose without the six
rounds of fixes. The cost is one subprocess per `shell` call in **every** repository, not only
an armed one — the plugin has no marker check of its own, and the cheap exit lives inside the
script, past the spawn. Measured at 10–40 ms here. Two reviewers corrected an earlier version of
this sentence that said "in an armed repository", which undercounted where the spawn happens.

One behaviour deliberately differs. The script has three outcomes and opencode v2's
`ctx.tool.hook("execute.before")` has two — throw or return; throwing is the only way to block
a tool call. (The v1 plugin API called this hook `tool.execute.before` and the tool `bash`.) So
the two `ask` states, where the gate is armed but cannot compute a subject, refuse on opencode
instead of prompting. v1's `permission.ask` did carry an `"ask" | "deny" | "allow"` status, and
it was rejected: it only fired when the tool requested a permission, so a ruleset that allowed
`bash` outright made the gate silently stop existing — the failure this mechanism is entirely
about. Its v2 counterpart, `ctx.permission.hook("evaluate")`, has a mutable `effect` and not
that hole: the `shell` tool asks on every call whose command parses, and the hook runs on
`allow` too, skipped only when the config already denies. It could turn the `ask` states into a
real prompt. It is not used because its event carries the parsed commands but not the
`workdir` the call runs in, and gating the location directory instead evaluates the wrong
repository whenever a call sets one. Stricter costs one retry after a
`git config ecomono.reviewBase`; gating the wrong repository costs the delivery.

The end-to-end test is the part worth keeping. Stubbing the script proves the translation and
nothing about the port — it is the two halves fitting together that can break, so
`opencode/plugins/tests/` drives the real script through the plugin against a real armed
repository: unarmed allows, a non-delivery allows, an unreviewed push refuses with the script's
own text, `git -C . push` and `gh -R o/r pr create` refuse, the leading-prefix valve stands the
gate down, an `ESCALATED` receipt refuses, an `APPROVED` receipt for the delivered bytes allows,
and one more commit after the review refuses again.

One guard in the plugin took three rounds and a wrong conclusion to get a test for, and the
sequence is the useful part. Writing the payload into the stdin of a script that has already
exited raises EPIPE, and an unhandled `error` event on a stream takes down the opencode process
— not the tool call — on an ordinary allowed command. Both judges removed
`child.stdin?.on("error", …)` and watched the suite stay green, which is how the original
assertion was found to be decorative.

The fault only surfaces while the event loop is still cold. Four shapes were measured with the
line deleted, 20 runs each: in the main suite 0/20 failed, alone in its own file 5/20, looping
40 attempts 1/20 — worse, because only the first attempt can fail — and with the fixture
pre-built by the runner, 2/20. **The conclusion drawn from those numbers was that the guard
could not be tested, and it was wrong.** The check was deleted and "no regression test is
possible" written into the code and into this document.

The re-judge round reopened it, and it was right to. A test does catch the mutation — 29 of 30
runs, against 0 of 30 false positives: the same logic in its own file with *nothing before the
spawn*, no `node:assert` import, no shared fixture module, no cleanup call after the await.
Importing `assert` and calling `rmSync` is enough work to take the identical test from catching
it every run to catching it none. Even the file's header comment cost a run, which is why the
prose lives here and a pointer lives there. It is not deterministic and a race never is, but a
regression that survives one run in thirty does not survive being worked on.

Those figures are from the v1 plugin on Bun 1.3.13. Re-measured after the v2 port on Bun 1.4.2,
one run of the file caught the mutation 30 of 30 times, with 0 of 30 false positives. The
`rmSync` restriction also turned out narrower than written above: cleanup *after* the awaited
hook call sits outside the cold window, since the spawn has already happened, so the file now
removes its fixture there. `tests/run-tests.sh` runs the file five times rather than once, and
through the runner, with that cleanup in place, it measured 20 of 20 caught and 0 of 20 false.

The judge's own explanation was wrong too, and checking it mattered: it attributed the 5/20 to a
payload near the 64 KiB pipe buffer, when that measurement used 1 MB. A sweep at 64 KiB+1,
100 KB, 200 KB, 500 KB and 1 MB reproduces at every size — the payload only has to clear the
buffer, and the pre-spawn work is what actually moved the number.

The lesson is not the one the deleted version recorded. "This cannot be tested" is a claim about
every possible test, and four failed attempts do not establish it — they establish that four
shapes failed. The rule this document keeps arriving at, applied here: a negative result needs
the same standard of evidence as a positive one, and the cheap move when a test will not fail on
a mutation is to keep removing things from the test, not to delete it.

One more of these is worth recording, because it is the same shape arriving from the opposite
direction. A judge reported that an `execFile` `maxBuffer` overrun sets `killed: true` with
`code: null`, indistinguishable from a timeout, and that the captured bytes never reach the
callback. Both halves went into a comment. The next round's other judge measured them: the code
is `ERR_CHILD_PROCESS_STDIO_MAXBUFFER`, `killed` is `undefined`, and the bytes *do* arrive in
`stdout` — the branch simply declines to read them, since a truncated JSON object is not a
decision. Re-measured here on Node 24 and Bun 1.3.13 before believing either judge, and again on
Bun 1.4.2 after the v2 port: the same code, `killed` still `undefined`, but `stdout` now holds
*at least* `maxBuffer` bytes rather than exactly that many, often more — 13 of 30 runs and, in a
later set at three payload sizes, 38 of 90 came back longer, by up to 176 KiB. The branch
order was right the whole time and its justification was wrong, which is the failure this
document has now recorded three times in one change: **a confident claim from a reviewer is a
hypothesis, and this repo's convention of writing measurements into comments only pays off if
the measurement is actually taken.**

Three more things were found by building it. `os.homedir()` is documented to read `$HOME` on POSIX and
bun does not — it resolves once at process start and ignores later assignment — so the plugin
reads the variable first, which is both the documented semantics and what lets a test point at
a fixture. And the tests live in a subdirectory because opencode discovers every `.ts`/`.js`
file directly under `plugins/` (v2: `packages/core/src/plugin/source-directory.ts`), whatever
`opencode.json` names. A test file at that level would be loaded as a plugin on every session
start. For the same reason the pure helpers live in `opencode/plugins/cave-compress/core.ts`:
v1 treated every export of a top-level `plugins/*.ts` as a plugin factory, and v2 loads each
top-level file as a plugin. Subdirectories are discovered too, but one without an
`index`/`server` entry is skipped silently, so `tests/` and `cave-compress/` are safe.

That discovery also exposed a drift class rather than closing one. `install.sh` links every
child of `opencode/plugins/`; `flake.nix` listed them by hand, so a plugin added to the
directory and forgotten in the flake ships on Arch and Debian and silently does not exist on
NixOS — and the check that would catch it is a check for a list that should not have existed.
The flake now enumerates the directory with `builtins.readDir`, which deletes the class instead
of guarding it.

### Onboard was registered as delegated and written as interactive

`agent-skills/ecomono-sdd-onboard/SKILL.md` says it "runs **inline**, not delegated… a
sub-agent cannot have it", and carries `metadata.delegate_only: false` — the only SDD phase
skill that does. Five places disagreed: `claude/agents/ecomono-sdd-onboard.md` existed with
`model: haiku`, both command files delegated to it, and the orchestrator's model table assigned
it a tier as a delegated phase. Its own procedure asks the user to pick among options and to
approve each phase, which a delegated call cannot do — on opencode only the `orchestrator` holds
`question: true`, and the Claude agent's tool list had no ask mechanism either.

Nothing read `delegate_only`; it was self-descriptive metadata. So this was a truth problem
rather than a runtime one, which is how it survived unnoticed — a flag stating a constraint,
with no reader to enforce it, next to five files quietly violating it.

An attempt to close it during an unrelated review made it worse and was reverted. Flipping the
flag to match the five places that delegate it left the interactive steps asserting something
the tool grants forbid. Adding a `resume_at` contract, so the orchestrator could hold the pauses
between per-phase relaunches, then failed on its own precondition: every persistence path needs
a `{change-name}`, which in the normal flow arrives as the literal `/ecomono-sdd-new <name>`
argument, and no phase here has ever had to derive one from a runtime conversation. Two blind
judges traced that independently; the receipt at `review/07569a6f9102` records the chain.

**Closed by deleting the delegation, not by supporting it.** The tool grants decide it and
nothing else gets a vote: `question` appears exactly twice in `opencode.json` and both are the
`orchestrator`, and no Claude sub-agent holds an ask mechanism either. A delegated onboard cannot
perform its own procedure. So `claude/agents/ecomono-sdd-onboard.md` is gone, the opencode
sub-agent definition and its task-allowlist entry are gone, both command files run the skill
inline unconditionally, and the orchestrator's model table no longer assigns it a tier — a phase
nothing delegates to has no model to pick.

Two of the three decisions this section used to demand dissolved on contact with that, and the
dissolution is the lesson. **Inline onboard *is* the orchestrator.** `sdd/{change-name}/state` is
already documented in `memory-convention.md` as orchestrator-written, so state and read-back stop
being onboard's problem the moment it stops pretending to be a sub-agent — no bespoke key, no
bespoke read-back step. The third shrank to nothing: the change name is not *derived* from the
conversation, it is **minted** at the end of the pick step by the thing that just spoke to the
user, and from there the walkthrough is an ordinary named change indistinguishable from one
started by `/ecomono-sdd-new <slug>`.

The reverted attempt failed because it tried to resolve all three from inside a delegated agent,
which is the one place none of them are solvable. Three decisions that look independent can share
a single wrong premise, and the useful move is to test the premise before pricing the decisions.

The trap that caught this twice — `SKILL.md` and `claude/agents/*.md` loaded independently with
nothing enforcing agreement — is now guarded by `check-inline-skill-drift.sh`: for every skill
declaring `delegate_only: false`, no agent file and no `opencode.json` agent entry may exist. It
is a set of skills compared against a set of files, which is the shape this document argues
survives, and unlike the key-learnings check it was watched failing in both halves before being
believed. That also gives `delegate_only` its first reader — until now it was self-descriptive
metadata nothing consulted, which is precisely how the contradiction lived so long.


### A rule nobody executed, and the difference between a mechanism and an invariant

`ecomono-judgment`'s hard rules said judges receive exact skill paths resolved from the registry
per `skill-resolver.md`, the same block injected into judge and fix prompts alike. Across two
judgments in one session — eight judge runs and two fix runs — every single sub-agent reported
`Skill Resolution: none`. The orchestrator never built the block, ten times running.

Worth being precise about what was and was not broken, because the parts are usually confused.
The registry (`.atl/skill-registry.md`) is real and regenerated per session. `skill-resolver.md`
gives four mechanically followable steps. The judge and fix prompt templates both carry the
`## Skills to load before work` placeholder in exactly the resolver's format. The sub-agents
reported the omission accurately, using the value the protocol defines for it, and the resolver
even states what that value means: "anything other than `paths-injected` means the delegator did
not do its job." **Every artifact was correct and consistent. The action simply never happened,
and nothing observed that it hadn't** — the value is a trailing field in a long report, and a
delegator reading its own omission can keep going. Which is what happened, eight times.

**The first version of this section said there could be no check for it, and that was wrong.** It
argued that the constrained artifact is a prompt string assembled in a model turn, never touching
disk, so no `check-*.sh` could ever see it — a real boundary rather than a backlog item, leaving
the rule self-evidencing through its report. A judge went looking instead of reasoning and found
the mechanism already shipped in this same repository and registered on the same matcher:
`claude/hooks/agent-model-gate.sh` is a
`PreToolUse` hook on this very `Agent` matcher that reads `.tool_input.model` and denies, and its
own test passes `"prompt":"find X"` inside `tool_input`. The prompt is in the payload. It is
inspectable **before** the sub-agent runs.

That is the sharpest instance of this document's recurring defect yet, because of where it sat: a
boundary asserted without checking whether this repo already had the tool to cross it, published
in the section arguing that exact mistake. The narrow claim was true — a static `check-*.sh` run
off-session sees nothing — and it was used to carry a broader one it did not support.

So `claude/hooks/judge-standards-gate.sh` now denies the launch of `ecomono-judge-a`, `-b` or
`-fix` when the prompt carries no `## Skills to load before work` heading. Denying beats reporting
for one reason: a report arrives after the round is paid for and can be read past, and this one
was, eight times. A denial cannot be forgotten — **on Claude Code, and on omp, whose extension
runs the same script on each `task` item that names an agent (not on an eval `agent()` spawn,
which carries no prompt).** opencode defines the same three judge agents and launches them through
its `task` tool, and no gate of this shape has been ported there, exactly as `agent-model-gate.sh`
was never ported. Both judges named it in the same round, and the first version of this sentence
claimed the property without the qualifier. What holds on some harnesses and not on another is an
asymmetry, not an enforcement.

**The gate asks one question — is the heading present — and arriving at one took three designs in
three review rounds.** The arc is worth the space, because it is this document's recurring lesson
compressed into a week. Design one judged the section under the FIRST occurrence of the heading:
two judges broke it from opposite directions in one round, a filled decoy above a real empty
section ALLOWED and a quoted example above a real filled block REFUSED. Design two judged EVERY
occurrence and required all populated: the next round produced two more false allows without
contrivance — a `###` sub-heading with no paths under it reads as a non-blank line, and the sole
occurrence sitting inside a fenced example reads as a real block. Neither shape was exotic; one is
the grouping pattern `skill-resolver.md` itself suggests, the other is that file's own worked
example pasted as context. Four escapes in two rounds, each found in the fix for the previous one,
is the curve this repo buried the key-learnings check and the unrelated-work guard on — both of
which died in WORKING TREES under review and never reached git history, which a judge proved by
searching it; the post-mortems are the only place a reader can verify them, and they live in two
files — the key-learnings sections above in this document, and the `ecomono:` freeze ceiling in
`agent-skills/ecomono-judgment/SKILL.md` that replaced the guard. An earlier version of this
sentence claimed both lived "in this document", citing one that does not; a judge checked. The root
is one sentence: "does this prompt carry real standards" is a question about MEANING, and both
parsers were answers to it wearing syntactic clothes.

So the parser was deleted rather than fixed a third time, which is what this repo did with the
review-receipt gate's delivery detection (the "Delivery detection went the other way" section
above): keep the part that is genuinely syntactic, write the ceiling. Presence
of the heading is that part, and it is not a consolation prize — the failure that motivated the
gate was launches whose prompts carried ad-hoc standards sections under other names, or none —
never this heading — and presence catches that entire shape. What presence deliberately does NOT
catch is a raw template pasted verbatim, heading present and placeholder unfilled; that lands on
the sub-agent's `none` report, and a judge was right to point out the two mechanisms split the
work rather than one covering everything.
Everything under the heading is the sub-agent's own `Skill Resolution` report to cover, and it
can, for a reason that was itself a round-1 fix: the placeholder no longer names real repository
paths, so an unfilled block under a real heading yields an honest `none` — named beside the
verdict per the gates table — instead of a false `paths-injected`. Every shape that killed the two
parsers is pinned in the gate's fixtures as an ALLOW, so the boundary is measured rather than
remembered, and the day someone reaches past it again the graveyard flips loudly.

What the gate cannot see is stated in it: everything below the heading line, whether the paths are
right, and whether two sub-agents in one round got the SAME block, since the hook sees one launch
at a time and holds no state. The static half of symmetry is `check-judge-twins.sh`; the per-round
half stays reported rather than enforced. That one IS a boundary — and this section has earned some
distrust of the word, so the upgrade path is named rather than implied: a PostToolUse audit that
records each launch's block and compares them within a round.

The gates table had a row for "no skill registry" and none for "registry present, delegator
skipped it" — it excused the environment and tolerated the omission. That asymmetry is fixed: a
sub-agent reporting it received no standards block is now a defect of the round's SETUP, named
beside the verdict rather than after the receipts, and explicitly NOT grounds to discard the
round. Ten launches of good findings would be absurd to throw away over a missing block — and
"ten launches" here survived two cleanup passes as "eight rounds", conflating the unit and the
count at once, until both round-5 judges converged on the one stale line. The units this section
uses are two ROUNDS of review containing ten LAUNCHES; any other figure in it is rot.

**The deeper correction is what the rule now requires.** Ten consecutive skips by a delegator who
was, in the same breath, hand-writing a RICHER standards block than the registry would have
produced — `claude/CLAUDE.md`, the `docs/DESIGN.md` sections bearing on the diff, the ceilings
already accepted, the mutation convention — is not evidence of a lazy operator. It is evidence
that the rule named a mechanism where it meant an invariant. What matters is that judges and the
fix agent review against the SAME standards, because a judge applying a different bar than the
fixer produces churn. Registry-resolved `SKILL.md` paths are one way to build that block, and the
right one when the target is SDD-shaped work, where the phase skills ARE the contract under
review. For an arbitrary diff the registry lists sixteen skills of which most — `compress`,
`help`, `proxy-manager` — have nothing to say about the code. So the requirement is now the
symmetry, the mechanism is scoped to where it earns its cost, and `paths-injected` is stated to
be about receiving exact paths rather than about where the delegator found them.

One thing this leaves mechanically checkable, and it is the only piece: `claude/agents/`'s two
judges are byte-identical modulo the letter, verified. Their symmetry is what makes a two-judge
round mean anything — an asymmetric tools list or an instruction one has and the other lacks
breaks the premise silently, exactly as it would have if the reporting sentence added here had
gone into one file and not the other. So `check-judge-twins.sh` now compares them: normalise the
identity letter, diff, fail on anything left.

Its one design decision is worth recording because the naive version passes the error it exists
to catch. Each file is normalised with ITS OWN letter, never with both. Collapsing `a` and `b`
everywhere maps a copy-paste error — judge-b's own text calling itself judge A — onto the same
string on both sides, and it passes. Mutation-proven: swapping in the both-letter version flips
exactly the two fixtures written for that error. The opposite axis — that the normalisation is
not too WIDE — is guarded too: a standalone `A`/`B` enumerating options has to survive as a
difference, and mutation shows which fixture owns that, since over-widening `norm()` flips exactly
one. The rest are ordinary diff sanity. This sentence has now carried a wrong count TWICE — "most
of them" refuted by one judge, then "two more" refuted by another's mutation — so it carries none:
the mutation is the census, and prose counting fixtures is the same rot as every other tally this
document has buried.

One of those fixtures was claiming credit it had not earned, which is the `t pass` problem in a
different costume. The case for a missing agent file passes whether or not the `[ -r ]` guard
exists, because one absent file shows up as a whole-file difference anyway. What the guard actually
prevents had no case at all: with BOTH files absent the two empty streams diff as equal, so the
check printed `ok` and exited 0 on a repository containing neither judge — reachable by running it
from the wrong directory. Measured, then covered.

No exception mechanism, deliberately. No legitimate asymmetry exists, so an ignore list would be
scaffolding for a case nobody has; if one appears the check fails loudly and whoever needs it adds
it visibly. And the check covers only the two judges — `ecomono-judge-fix` is a twin of nothing.

### A registration is not a gate, and the check that said otherwise

`check-hook-install-drift.sh` compares the hook REGISTRATIONS the template declares against the
ones the live `settings.json` holds. It was written after a review gate shipped armed while its
hook was never in the live file, and it survived four rounds of judges. It still had a false green
in it, and the way it was found is the point: by following its own advice.

Its refusal says "Add it by hand, or the gate it implements is not running on this machine." Doing
exactly that — adding the registration for a hook added in the same change — turned the truthful
failure into `ok`. The script was not on disk, because `~/.claude/hooks` is a symlink into the Nix
store and read-only; only a `home-manager` build from the flake input can put a file there. So the
live file registered a command that did not exist, and a check whose entire subject is "is the
declared gate actually running" reported all registrations present.

Reproduced deliberately afterwards, through the `ECOMONO_LIVE_SETTINGS` seam, to be sure it was
the check and not the machine: registration present, script absent, `ok all 9 template hook
registrations are present live`, exit 0.

So the check now also asks whether each registered command is RUNNABLE — a regular file with its
execute bit, not merely a path that exists. The distinction was a judge round's finding, both
judges independently: `os.path.exists` is true for a directory and for a script that lost `+x` in
a copy or an interrupted deploy, and this repo invokes its `.sh` hooks directly, so the bit is
load-bearing for exactly the entries the check reaches (the interpreter-wrapped ones are already
skipped as multiword). The fixture stubs had to gain `chmod +x` in the same movement — the check
and its suite encode "what counts as an installed hook" in two places, and a judge named the
coupling before it bit.

RUNNABLE stops at bytes, and the next round measured exactly where. A zero-byte file with `+x`
is refused: it executes, but under this repo's own hook semantics exit 0 with no output means
ALLOW, so an empty gate is a permanent allow — the declared gate functionally absent. One judge
called the empty file harmless because it runs; the other traced what "runs" means for a GATE,
and the second reading is the one the hook contract supports, verified against the gates
themselves. But the size clause closes only that slice, and the round after it landed both
judges converged on the remainder: a non-empty no-op — shebang-only, comment-only, a body of
`true` — passes all three clauses and is the same silent allow. The suite's own seed stub is
that exact shape, which is fine for what those fixtures test (registration comparison, where
content is irrelevant) and is said there so nobody re-finds it. The class is NAMED rather than
chased: stripping comments to find "real" content is deciding what a script does, which is
meaning — the curve this repo has now buried three checks on in one week. The shebang case
(interpreter missing, loud rc 126 under bash/sh) sits in the same ceiling. What would actually
close the class is behavioural: invoke each hook with a probe payload and compare what it does —
a different check with a different cost, named as the upgrade path and not built.

Two design rules shape the how, both learned the hard way in this file already. It is NOT a
tokenizer — "which token is the script" is shell grammar, and this file deleted one tokenizer for
exactly that reason, so any command that splits into more than one word is skipped and the skip is
PRINTED rather than left implicit. Saying "a command with arguments" here would overclaim, since a
quoted single path containing a space splits too — the check's own note was corrected for exactly
that, and the first version of this paragraph reintroduced the overclaim in the description of the
correction. And the resolution goes
through an `ECOMONO_HOOKS_HOME` seam, because the first version coupled a hermetic fixture suite to
whatever the machine running it happened to have installed: four existing cases broke instantly,
since the template names a hook this machine has not been given yet — which is precisely the state
the suite has to be able to describe from outside.

The ordering this exposes is worth stating plainly, because it is counter-intuitive and the check's
own message does not say it: **deliver the script first, register it second.** `settings.json` is
seeded once and Nix declines to manage it, while `~/.claude/hooks` is Nix-managed and nothing else
may write it. The two halves of installing a hook therefore arrive by different routes, and doing
them in the wrong order produces a green check over a gate that cannot run.

### The side panel was removed (2026-12-01)

The side panel is gone from both harnesses, the Claude Code git panel plugin and the omp side panel, at the user's
request: lazygit inside the neovim multiplexer replaces it. The `alt+w` and `alt+g` panel keys in the omp entries
above describe the state at the time they were written. `claude/plugins` stays as a marketplace that lists no
plugin, kept registered only as a shortcut (the install scripts still uninstall a stale `panel@ecomono` or
`org-todo@ecomono`); it can be dropped once no install carries either.
