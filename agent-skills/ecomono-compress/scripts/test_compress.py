"""Compression pipeline test — run: python3 test_compress.py

Covers the parts where a mistake is silent rather than loud:

  * protect()/restore() — the masking that stops the prose rules from rewriting
    code, inline code and URLs. If masking leaks, the file is corrupted and the
    only evidence is a diff nobody reads.
  * extract_code_blocks() — a hand-rolled CommonMark fence scanner with four
    off-by-one edges (fence length, indent depth, info string on the close,
    unclosed fence at EOF). compress._mask_code_blocks runs the same shared
    scanner, so both are fed the same inputs and required to agree.
  * every validator on BOTH sides — a validator only ever shown valid input is
    untested, and half of these downgrade to a warning rather than an error.
  * detect_file_type() on each class it claims, plus one it must refuse to claim.
  * compress_file()'s guard ladder — every branch that decides NOT to compress.

Three corruption bugs were found while writing this file and are now fixed; the
cases that caught them are the regression tests. Each one was silent because the
masker and the validator shared a blind spot, so the pair agreed on a wrong
answer — which is why the fence and indent cases are fed to BOTH and required to
match rather than each being checked alone.
"""
import json
import os
import shutil
import sys
import tempfile
import time
from pathlib import Path
from unittest import mock

sys.path.insert(0, str(Path(__file__).parent))
import compress as C  # noqa: E402
import detect as D  # noqa: E402
import validate as V  # noqa: E402

failures = []
counts = {"compress": 0, "validate": 0, "detect": 0, "pipeline": 0, "keys": 0}


def check(area, label, got, want):
    counts[area] += 1
    if got != want:
        failures.append(f"{area}/{label}: got {got!r}, want {want!r}")


def truthy(area, label, got):
    counts[area] += 1
    if not got:
        failures.append(f"{area}/{label}: expected truthy, got {got!r}")


TMP = Path(tempfile.mkdtemp(prefix="ecomono-compress-test-"))


def write(name, body):
    p = TMP / name
    p.write_text(body)
    return p


def verdict(fn, orig, comp):
    """Run one validator in isolation. Returns (is_valid, n_errors, n_warnings)."""
    r = V.ValidationResult()
    fn(orig, comp, r)
    return (r.is_valid, len(r.errors), len(r.warnings))


# ===========================================================================
# 1. protect() / restore() — the masking contract
# ===========================================================================

DOC = (
    "# T\n\n"
    "Prose with `validate.py` and https://ex.com/the/path?a=b in it.\n\n"
    "```py\n"
    "import os\n"
    "the utilize implement\n"
    "```\n\n"
    "More the prose.\n"
)

masked, stash = C.protect(DOC)
# Round-trip is the whole point of masking: nothing may be lost or reordered.
check("compress", "protect/restore round-trip", C.restore(masked, stash), DOC)
# Blocks are stashed before headings, inline code and URLs, so a URL inside a
# fence is captured once (as part of the block) and not double-stashed.
check("compress", "stash order", stash, [
    "```py\nimport os\nthe utilize implement\n```",
    "# T",
    "`validate.py`",
    "https://ex.com/the/path?a=b",
])
# The masked text must contain no fence, backtick or scheme left for the rules
# to chew on.
check("compress", "masked text has no backticks", "`" in masked, False)
check("compress", "masked text has no urls", "https://" in masked, False)

# Placeholders use private-use delimiters specifically so \w and \s rules cannot
# match them. If a rule could, "the " removal would eat one and restore() would
# leave a dangling index.
truthy("compress", "placeholder survives the rules", C._placeholder(0) in
       C.protect("```\nx\n```\n")[0])

out = C.rule_compress(DOC)
# Code, inline code and URL come back byte-identical even though each contains
# text the rules rewrite ("the ", "utilize", "implement", "validate").
truthy("compress", "fenced block verbatim", "the utilize implement" in out)
truthy("compress", "inline code verbatim", "`validate.py`" in out)
truthy("compress", "url verbatim", "https://ex.com/the/path?a=b" in out)
# ...while unprotected prose IS rewritten. Without this the test above would
# pass on a rule_compress that does nothing at all.
truthy("compress", "prose is actually compressed", "More prose." in out)

# Compression is idempotent: the output of the rules is a fixed point, so a file
# already compressed once is not degraded by a second pass.
check("compress", "idempotent", C.rule_compress(out), out)

# ===========================================================================
# 2. rule_compress — degenerate inputs and pass-through
# ===========================================================================

check("compress", "empty input", C.rule_compress(""), "")
check("compress", "whitespace only", C.rule_compress("   \n\n\t"), "")
check("compress", "single word untouched", C.rule_compress("hello"), "hello")
# Nothing to remove -> byte-identical (modulo the documented outer strip).
check("compress", "terse prose passes through", C.rule_compress("# T\n\nTerse text.\n"), "# T\n\nTerse text.")
# Blank-line runs collapse to exactly one blank line, never zero.
check("compress", "blank run collapse", C.rule_compress("a\n\n\n\n\nb"), "a\n\nb")

# Each rule family, one representative, so a deleted regex group is caught.
for label, src, want in [
    ("filler word", "This is just a test.", "This is a test."),
    ("phrase replace", "Run it in order to build.", "Run it to build."),
    ("word replace", "We utilize configuration.", "We use config."),
    ("permissive opener", "You should run it.", "run it."),
    ("intensifier + I-prefer", "I strongly prefer tabs.", "prefer tabs."),
    ("you can", "You can run it.", "run it."),
    ("article removal", "the cat sat on the mat", "cat sat on mat"),
    ("softener", "This is usually fine.", "This is fine."),
    ("connective", "However, it broke.", ", it broke."),
]:
    check("compress", label, C.rule_compress(src), want)

# Markdown-significant indentation survives: list markers keep their indent and
# blockquotes keep their marker, because the validator counts bullets and would
# not notice a flattened nested list.
# --- Headings are protected from fluff removal, like code/URLs and paths ---
# validate_headings errors on any same-count heading text/order change (it
# breaks in-document anchor links), so a filler word rewritten out of a
# heading used to revert the whole compression via __main__'s retry-then-
# restore loop.
check("compress", "heading with filler word untouched",
      C.rule_compress("# Just Getting Started\n\nBody.\n"),
      "# Just Getting Started\n\nBody.")

check("compress", "list indent preserved",
      C.rule_compress("1. the first item\n2) the second\n  - nested   the thing\n> quote   the thing"),
      "1. first item\n2) second\n  - nested thing\n> quote thing")
# A 3-space indent is prose (leading space dropped); 4+ is an indented code
# block and the line is returned verbatim, spacing included.
check("compress", "3-space indent is prose", C.rule_compress("   the  a"), "a")
check("compress", "4-space indent keeps spacing", C.rule_compress("x\n\n    keep  a"), "x\n\n    keep  a")

# --- CommonMark indented code blocks are protected like fenced ones --------
# The word rules run over prose only. A 4-space indented block is code, so its
# body must survive byte-for-byte, not merely keep its leading whitespace.
check("compress", "indented code body survives verbatim",
      C.rule_compress("Prose.\n\n    validate the utilize implement\n\nAfter.\n"),
      "Prose.\n\n    validate the utilize implement\n\nAfter.")
check("compress", "indented block reaches the stash",
      len(C.protect("x\n\n    validate the utilize\n")[1]), 1)
# Interior blank lines belong to the block; the run ends at real prose.
check("compress", "indented block spans interior blanks",
      C.rule_compress("P.\n\n    a the utilize\n\n    b the utilize\n\nQ the utilize.\n"),
      "P.\n\n    a the utilize\n\n    b the utilize\n\nQ use.")
# An indented line continuing the paragraph above is prose, not a code block.
check("compress", "indented continuation is still prose",
      C.rule_compress("Lead in\n    the utilize of it"),
      "Lead in\n    use of it")

# --- An unclosed fence is stashed, not emitted verbatim --------------------
# The markdown is malformed either way, but emitting it let the prose rules
# rewrite the code inside it.
check("compress", "unclosed fence body survives verbatim",
      C.rule_compress("intro\n```py\nvalidate the utilize\n"),
      "intro\n```py\nvalidate the utilize")

# --- Frontmatter is data, never prose (upstream 8e0e22b) -------------------
# A loader parses it: the rules turned `name: just-the-basics` into
# `name: -the-basics` and the CLI still printed "Valid".
FM = "---\nname: just-the-basics\ndescription: You can use this skill when you really need to just deploy the service.\n---\n\n"
FM_DOC = FM + "# Deploy\n\nYou should really just make sure to read the notes before you deploy the service.\n"
check("compress", "frontmatter reattached byte-identical", C.rule_compress(FM_DOC)[:len(FM)], FM)
truthy("compress", "body after frontmatter still compressed", len(C.rule_compress(FM_DOC)) < len(FM_DOC) - 20)
# A UTF-8 BOM before `---` hid the frontmatter from both sides: the body rules
# collapsed `name: x  y`, and the validator, seeing no frontmatter, passed it.
BOM_DOC = "\ufeff---\nname: x  y\n---\nthe  prose really basically\n"
check("compress", "BOM frontmatter reattached byte-identical", C.rule_compress(BOM_DOC), "\ufeff---\nname: x  y\n---\nprose")

# --- A removal never crosses a newline --------------------------------------
# `\bthe\s+` ate the newline before a masked fence placeholder and glued the
# fence opener onto the prose line; validation rejected it, so a fence under a
# prose line ending in a filler word could never be compressed.
for _label, _src in [
    ("list-nested fence", "a\n  - sub\n    code the\n    ```\n\nx"),
    ("tab-indented fence", "a\n  - sub\n    code line the\n\t```\n\nx"),
    ("top-level fence", "a the\n```\nx\n```"),
]:
    _out = C.rule_compress(_src)
    check("compress", f"filler before {_label} keeps the line break", _out, _src)
    check("compress", f"filler before {_label} validates clean", verdict(V.validate_code_blocks, _src, _out), (True, 0, 0))
for _src in ["a really\nfoo", "x provides the\nway to go"]:
    check("compress", f"removal keeps line count: {_src!r}", C.rule_compress(_src).count("\n"), 1)

# --- A fence nested in a list item is code (4+ columns, no blank line before)
# Neither the 0-3 space fence rule nor the blank-line-gated indented rule saw it,
# so the body was rewritten as prose: `echo "   deploy"`.
NESTED = ('# Deploy\n\nSome prose that is really just quite verbose here.\n\n1. Setup:\n   - Run this:\n'
          '     ```bash\n     echo "you should basically make sure to deploy"\n     ```\n')
truthy("compress", "list-nested fence body survives verbatim",
       '     echo "you should basically make sure to deploy"\n' in C.rule_compress(NESTED) + "\n")

# --- A tab indents code exactly like 4 spaces -------------------------------
TAB_DOC = "# T\n\nSome prose that is really just quite verbose here.\n\n\techo the really basic thing\n"
truthy("compress", "tab-indented code survives verbatim", "\techo the really basic thing" in C.rule_compress(TAB_DOC))

# --- restore() no longer collides with a literal placeholder ---------------
# protect() lengthens its delimiters until neither occurs in the input, so a
# source that already contains a placeholder-shaped run cannot make a stashed
# block reappear inside the prose.
inj = C._PH_OPEN + "0" + C._PH_CLOSE + " literal here\n\n```\nBLOCK the\n```\n"
check("compress", "literal placeholder does not duplicate the block",
      C.rule_compress(inj).count("BLOCK the"), 1)
check("compress", "literal placeholder survives untouched",
      C._PH_OPEN + "0" + C._PH_CLOSE in C.rule_compress(inj), True)

# ===========================================================================
# 3. extract_code_blocks — fence scanner off-by-ones
#    compress._mask_code_blocks shares this scanner; the two must agree,
#    because masking and validation disagreeing is exactly how a corrupted file
#    passes validation.
# ===========================================================================

FENCE_CASES = [
    ("backtick pair", "a\n```\nx\n```\nb", ["```\nx\n```"]),
    ("tilde pair", "a\n~~~\nx\n~~~\nb", ["~~~\nx\n~~~"]),
    # A 3-backtick line inside a 4-backtick block is content, not a close.
    ("nested shorter fence is content", "````\n```\ninner\n```\n````", ["````\n```\ninner\n```\n````"]),
    # Close must be >= open, so ``` cannot close ````.
    ("shorter fence cannot close longer", "````\nx\n```\ny\n````", ["````\nx\n```\ny\n````"]),
    # A close line carrying an info string is not a close.
    ("info string on close is content", "```py\nx\n```py\ny\n```", ["```py\nx\n```py\ny\n```"]),
    # CommonMark allows up to 3 spaces of fence indent, 4 makes it indented code.
    ("3-space indent is a fence", "   ```\nx\n   ```", ["   ```\nx\n   ```"]),
    # 4+ columns is a fence nested in a list item: it closes at a matching fence
    # also indented 4+, or just before the first line indented less than 4. A
    # lone marker so only over-masks the rest of its list item, never swallows
    # forward to a real fence. (CommonMark at top level reads this one as an
    # indented line plus a paragraph; masking it is the safe error direction.)
    ("4-space fence ends at the dedent after it", "    ```\nx\n    ```", ["    ```", "    ```"]),
    ("list-nested fence, no blank line before", "1. Setup:\n     ```bash\n     echo hi\n     ```\n- next",
     ["     ```bash\n     echo hi\n     ```"]),
    ("tab-indented fence", "- a:\n\t```\n\tx the\n\t```\n", ["\t```\n\tx the\n\t```"]),
    ("nested fence cannot close on a shallow one", "- a:\n    ```\n    x\n```\ny\n```",
     ["    ```\n    x", "```\ny\n```"]),
    # Unclosed fence at EOF is dropped rather than reported as a block.
    # An unclosed fence is code, not something to skip: the masker stashes it so
    # the prose rules cannot rewrite its body, and the extractor must agree.
    ("unclosed kept as code", "a\n```\nx\ny", ["```\nx\ny"]),
    ("unclosed drops trailing blanks", "a\n```\nx\n\n", ["```\nx"]),
    ("two blocks", "```\na\n```\nmid\n```\nb\n```", ["```\na\n```", "```\nb\n```"]),
    ("no trailing newline", "```\na\n```", ["```\na\n```"]),
    ("empty input", "", []),
    ("no fences", "just prose\n", []),
]
for label, src, want in FENCE_CASES:
    check("validate", f"fence {label}", V.extract_code_blocks(src), want)
    # Same input through the masker: every block the extractor found must have
    # been replaced by a placeholder, and nothing else may move.
    st = []
    C._mask_code_blocks(src, st)
    check("validate", f"mask agrees on {label}", st, want)

# The validator's blind spot is what made indented-code corruption silent: the
# masker skipped those blocks AND the extractor did, so the two agreed on a wrong
# answer. validate_code_blocks must see them now.
check("validate", "indented block extracted",
      V.extract_indented_blocks("P.\n\n    code the\n\nQ.\n"), ["    code the"])
check("validate", "indented continuation is not a block",
      V.extract_indented_blocks("Lead in\n    not code\n"), [])
check("validate", "tab-indented block extracted", V.extract_indented_blocks(TAB_DOC), ["\techo the really basic thing"])
check("validate", "tab-indented block rewritten is an error",
      verdict(V.validate_code_blocks, TAB_DOC, TAB_DOC.replace("the really basic ", "basic ")), (False, 1, 0))
check("validate", "list-nested fence rewritten is an error",
      verdict(V.validate_code_blocks, NESTED, NESTED.replace("you should basically make sure to ", "   ")), (False, 1, 0))
# Text after a fence is a block boundary on BOTH sides: the masker used to see its
# placeholder as prose and the validator its blanked lines as a blank line.
AFTER_FENCE = "- a:\n    ```\n    x\n    ```\n    you should really check it\n"
check("validate", "indented line right after a fence is a block",
      V.extract_indented_blocks(AFTER_FENCE), ["    you should really check it"])
truthy("compress", "indented line right after a fence is masked",
       "    you should really check it" in C.rule_compress(AFTER_FENCE))
# ===========================================================================
# 4. Extractors
# ===========================================================================

# Trailing ")" is excluded so a markdown link's closing paren is not swallowed.
check("validate", "urls in markdown link",
      V.extract_urls("see https://a.com/x and (https://b.com/y) end"),
      {"https://a.com/x", "https://b.com/y"})
check("validate", "no urls", V.extract_urls("plain prose"), set())

# A path needs a prefix or an interior separator; a bare word must not count,
# or every sentence would register as a path change.
check("validate", "paths found",
      V.extract_paths("./a/b.md and src/main.py and plain word and /etc/hosts"),
      {"./a/b.md", "src/main.py", "/etc/hosts"})
check("validate", "bare word is not a path", V.extract_paths("just words here"), set())

check("validate", "bullets counted", V.count_bullets("- a\n* b\n+ c\n  - d\nnot"), 4)
check("validate", "no bullets", V.count_bullets("prose\n"), 0)

# 7 hashes is not a heading, and a hash without a space is not either.
check("validate", "headings", V.extract_headings("# A\n## B \ntext\n####### too many\n#nospace"),
      [("#", "A"), ("##", "B")])

# Inline code inside a fenced block must not be collected, or a code block full
# of backticks would inflate the count on both sides.
check("validate", "inline code skips fences",
      V.extract_inline_codes("a `x` b\n```\n`hidden`\n```\nc `y` d"), ["x", "y"])
check("validate", "inline code skips tilde fences",
      V.extract_inline_codes("a `x`\n~~~\n`hid`\n~~~\n`y`"), ["x", "y"])
check("validate", "inline code across two fences",
      V.extract_inline_codes("```\n`h1`\n```\nmid `keep` mid\n```\n`h2`\n```\ntail `keep2`"),
      ["keep", "keep2"])
# A fence indented within CommonMark's 0-3 space margin is still a real fence
# (extract_code_blocks/_blank_fenced_regions already treat it as one). The old
# fence-stripper here used a standalone `^```...^```` regex anchored to column
# 0, so an indented fence's markers survived and re-paired with real inline
# code elsewhere in the file — corrupting the whole document's count, not just
# missing the one block. Confirmed on the pre-fix code: it returned
# ['x', '\n ', '\n ', '\n\nc '] instead of ['x', 'y'].
check("validate", "inline code skips indented fence (leaked markers)",
      V.extract_inline_codes("a `x` b\n\n ```\n `hidden`\n ```\n\nc `y` d"),
      ["x", "y"])

# CommonMark pairs a code span by backtick-run length: an opening run of N closes
# only with a run of exactly N. A stray mid-line "```" has no closing run, so it
# is not a span; a single-backtick pairing used to bind one of its backticks to
# the next real span's opener, shifting every later span on the line.
STRAY = "inside a ```diff fence, then run `the basically utilize cmd` now"
SPAN = "`the basically utilize cmd`"
check("validate", "inline code ignores stray triple-backtick run",
      V.extract_inline_codes(STRAY), ["the basically utilize cmd"])
_masked, _stash = C.protect(STRAY)
check("compress", "stray triple-backtick run: real span masked whole", _stash, [SPAN])
check("compress", "stray triple-backtick run: span survives rule_compress byte-identical",
      C.restore(C.rule_compress(_masked), _stash).count(SPAN), 1)
check("compress", "stray triple-backtick run: pipeline output keeps span",
      SPAN in C.rule_compress(STRAY), True)
check("validate", "inline code: double-backtick span holding a single backtick",
      V.extract_inline_codes("use ``a ` b`` here"), ["a ` b"])
check("validate", "inline code: two ordinary spans still pair",
      V.extract_inline_codes("run `a` then `b` now"), ["a", "b"])
check("compress", "two ordinary spans both masked",
      C.protect("run `a` then `b` now")[1], ["`a`", "`b`"])

# ===========================================================================
# 5. Validators — accept AND reject, and error vs warning severity
# ===========================================================================

# (label, validator, original, compressed, (is_valid, n_errors, n_warnings))
VALIDATOR_CASES = [
    # Code blocks: an error, because a rewritten code block is data loss.
    ("code blocks identical", V.validate_code_blocks, "```\na\n```", "```\na\n```", (True, 0, 0)),
    ("code blocks changed", V.validate_code_blocks, "```\na\n```", "```\nb\n```", (False, 1, 0)),
    ("code blocks dropped", V.validate_code_blocks, "```\na\n```", "gone", (False, 1, 0)),
    # Indented blocks count as code too — the twin blind spot that let a rewritten
    # indented block validate clean.
    ("indented block identical", V.validate_code_blocks,
     "P.\n\n    a the\n\nQ.", "P.\n\n    a the\n\nQ.", (True, 0, 0)),
    ("indented block rewritten", V.validate_code_blocks,
     "P.\n\n    validate the\n\nQ.", "P.\n\n    check the\n\nQ.", (False, 1, 0)),
    # Fenced and indented blocks are compared in DOCUMENT order, not grouped by
    # type: two blocks that swap relative position are a real reordering of the
    # file's code, and a type-grouped comparison reports them as identical.
    ("fenced and indented blocks keep document order", V.validate_code_blocks,
     "# T\n\n```\nA\n```\n\nprose\n\n    indented B\n\ntail\n",
     "# T\n\n```\nA\n```\n\nprose\n\n    indented B\n\ntail\n", (True, 0, 0)),
    ("fenced and indented blocks swapped is an error", V.validate_code_blocks,
     "# T\n\n```\nA\n```\n\nprose\n\n    indented B\n\ntail\n",
     "# T\n\n    indented B\n\nprose\n\n```\nA\n```\n\ntail\n", (False, 1, 0)),
    # URLs: an error. Set-compared, so reordering is fine but losing one is not.
    ("urls preserved out of order", V.validate_urls, "https://a.com/x https://b.com/y",
     "https://b.com/y then https://a.com/x", (True, 0, 0)),
    ("url lost", V.validate_urls, "https://a.com/x", "gone", (False, 1, 0)),
    ("url invented", V.validate_urls, "text", "https://evil.com/x", (False, 1, 0)),
    # Headings: a count mismatch (heading dropped/added outright) short-circuits
    # as a warning, before the text/order comparison runs. A same-count rename
    # or reorder is an error — it silently breaks in-document anchor links
    # (same text -> same slug), so it must not validate clean.
    ("headings identical", V.validate_headings, "# A\n## B", "# A\n## B", (True, 0, 0)),
    ("heading dropped", V.validate_headings, "# A\n## B", "# A", (True, 0, 1)),
    ("heading retitled", V.validate_headings, "# A\n## B", "# A\n## C", (False, 1, 0)),
    ("heading level changed", V.validate_headings, "# A\n## B", "# A\n### B", (False, 1, 0)),
    # Paths: a lost path is an error (a promised file reference vanished);
    # an added one stays a warning (prose legitimately gains a reference).
    ("path preserved", V.validate_paths, "src/main.py", "see src/main.py", (True, 0, 0)),
    ("path lost", V.validate_paths, "src/main.py", "nothing", (False, 1, 0)),
    ("path added", V.validate_paths, "prose", "see src/main.py", (True, 0, 1)),
    # A real lost path — 2+ slash levels and an extension — is still an error.
    ("real path lost", V.validate_paths, "see src/utils/helper.py for it", "see nothing for it", (False, 1, 0)),
    # Slash idioms match the bare word/word alternative but aren't paths, so
    # losing them on a reword ("and/or" -> "or") stays a warning, not an error.
    ("slash idiom lost is a warning, not an error", V.validate_paths,
     "and/or he/she a couple times, before/after lunch",
     "or she a couple times, after lunch", (True, 0, 1)),
    # A bare two-segment reference with no extension/prefix is still a real
    # path (the repo's own doc convention, e.g. "claude/hooks") — must error,
    # not warn, when lost.
    ("extensionless directory path lost is an error", V.validate_paths,
     "see claude/hooks for it", "see nothing for it", (False, 1, 0)),
    ("bare slash idiom lost is a warning", V.validate_paths,
     "and/or", "or", (True, 0, 1)),
    ("date-shaped match lost is a warning, not an error", V.validate_paths,
     "logged on 2024/01/15 today", "logged today", (True, 0, 1)),
    ("three-way idiom lost is a warning, not an error", V.validate_paths,
     "run before/during/after the change", "run the change", (True, 0, 1)),
    # Sentence-final period: PATH_REGEX's bare-word alternative swallows the
    # trailing "." into the match, so the carve-outs must still fire on it.
    ("sentence-final idiom lost is a warning, not an error", V.validate_paths,
     "This applies before/after.", "This applies.", (True, 0, 1)),
    ("sentence-final date-shaped match lost is a warning, not an error", V.validate_paths,
     "It happened on 2024/01/15.", "It happened.", (True, 0, 1)),
    # Ellipsis: PATH_REGEX's char class admits consecutive periods, so a
    # sentence-final "..." must strip down to the real token just like a
    # single "." does — the idiom stays a warning, not an error.
    ("sentence-final ellipsis idiom lost is a warning, not an error", V.validate_paths,
     "This applies before/after...", "This applies.", (True, 0, 1)),
    # Two-segment bare numeric tokens ("3/15", "50/50", "1/2") — a real path
    # segment is essentially never a bare integer, so these stay warnings too.
    ("two-segment numeric match lost is a warning, not an error", V.validate_paths,
     "the score was 3/15 today", "the score was low today", (True, 0, 1)),
    ("fifty-fifty numeric match lost is a warning, not an error", V.validate_paths,
     "odds are 50/50 here", "odds are even here", (True, 0, 1)),
    ("one-half numeric match lost is a warning, not an error", V.validate_paths,
     "roughly 1/2 of them", "roughly half of them", (True, 0, 1)),
    # Inline code: losing one is an error, inventing one is only a warning.
    ("inline code preserved", V.validate_inline_codes, "`a` `b`", "`b` `a`", (True, 0, 0)),
    ("inline code lost", V.validate_inline_codes, "`a` `b`", "`a`", (False, 1, 0)),
    ("inline code count dropped", V.validate_inline_codes, "`a` `a`", "`a`", (False, 1, 0)),
    ("inline code invented", V.validate_inline_codes, "`a`", "`a` `z`", (True, 0, 1)),
    ("inline code none either side", V.validate_inline_codes, "prose", "prose", (True, 0, 0)),
    # Characterization pins: validators that already exist ignore a changed
    # number — only validate_numbers owns that, so these must hold unchanged.
    ("pin: paths ignore a changed number", V.validate_paths, "at most 3 attempts", "max 5 attempts", (True, 0, 0)),
    ("pin: inline code unchanged by numbers", V.validate_inline_codes, "`a` 3 times", "`a` 5 times", (True, 0, 0)),
    # Numbers: only ADDED values are errors (a dropped sentence is fine). A
    # changed value is an addition of the new one. Digits that replace a number
    # the original spelled out are allowed; identifiers compare as whole tokens.
    ("number changed", V.validate_numbers, "retry at most 3 attempts", "max 5 attempts", (False, 1, 0)),
    ("number invented", V.validate_numbers, "retry on failure", "retry 4 times on failure", (False, 1, 0)),
    ("number identical", V.validate_numbers, "wait 30s, 2.5% of 1,000", "wait 30s, 2.5% of 1,000", (True, 0, 0)),
    ("number dropped is fine", V.validate_numbers, "retry 3 times. Wait 10s.", "retry.", (True, 0, 0)),
    ("number repeated beyond original", V.validate_numbers, "3 retries", "3 retries, then 3 more", (False, 1, 0)),
    ("decimal changed", V.validate_numbers, "ratio 0.5", "ratio 5", (False, 1, 0)),
    ("decimal changed digit", V.validate_numbers, "ratio 0.5", "ratio 0.6", (False, 1, 0)),
    # Thousands separators are normalised (changed from a pinned reject): "1,000" and "1000" are one value.
    ("thousands separator dropped is accepted", V.validate_numbers, "1,000 rows", "1000 rows", (True, 0, 0)),
    ("thousands separator added is accepted", V.validate_numbers, "1000 rows", "1,000 rows", (True, 0, 0)),
    ("thousands to k stays rejected", V.validate_numbers, "1,000 rows", "1k rows", (False, 1, 0)),
    ("emphasis underscore around number", V.validate_numbers, "retry 3 times", "retry _3_ times", (True, 0, 0)),
    ("emphasis star around number", V.validate_numbers, "retry 3 times", "retry *3* times", (True, 0, 0)),
    ("emphasis bold around number", V.validate_numbers, "retry 3 times", "retry **3** times", (True, 0, 0)),
    ("emphasis does not hide a changed number", V.validate_numbers, "retry 3 times", "retry **5** times", (False, 1, 0)),
    ("ordinal word to suffix stays rejected", V.validate_numbers, "first", "1st", (False, 1, 0)),
    ("twice to 2x stays rejected", V.validate_numbers, "twice", "2x", (False, 1, 0)),
    ("thirteen to 13 stays rejected", V.validate_numbers, "thirteen", "13", (False, 1, 0)),
    ("list rewritten inline stays rejected", V.validate_numbers, "1. a\n2. b", "(1) a (2) b", (False, 1, 0)),
    ("version changed", V.validate_numbers, "needs 1.2.3", "needs 1.2.4", (False, 1, 0)),
    ("version prefix changed", V.validate_numbers, "use v2", "use v3", (False, 1, 0)),
    ("percent changed", V.validate_numbers, "90% coverage", "80% coverage", (False, 1, 0)),
    ("sign dropped", V.validate_numbers, "offset -5", "offset 5", (False, 1, 0)),
    ("date part changed", V.validate_numbers, "on 2026-12-14", "on 2026-12-15", (False, 1, 0)),
    ("unit number changed", V.validate_numbers, "timeout 30s", "timeout 60s", (False, 1, 0)),
    # A glued suffix (letters or %) is part of the token; a spaced unit is not merged.
    ("unit spaced to glued is rejected", V.validate_numbers, "timeout 30 s", "timeout 30s", (False, 1, 0)),
    ("unit word to glued is rejected", V.validate_numbers, "wait 30 seconds", "wait 30s", (False, 1, 0)),
    ("unit suffix changed s->m", V.validate_numbers, "timeout 30s", "timeout 30m", (False, 1, 0)),
    ("unit suffix dropped", V.validate_numbers, "timeout 30s", "timeout 30", (False, 1, 0)),
    ("unit suffix case-insensitive", V.validate_numbers, "limit 64MiB", "limit 64mib", (True, 0, 0)),
    ("size unit changed MiB->GiB", V.validate_numbers, "limit 64MiB", "limit 64GiB", (False, 1, 0)),
    ("unit ms->s", V.validate_numbers, "5ms", "5s", (False, 1, 0)),
    ("percent dropped", V.validate_numbers, "50% cache", "50 cache", (False, 1, 0)),
    ("percent invented", V.validate_numbers, "10 items", "10% items", (False, 1, 0)),
    ("hex compared whole", V.validate_numbers, "mask 0xAB", "mask 0xCD", (False, 1, 0)),
    ("hex case-insensitive", V.validate_numbers, "mask 0xAB", "mask 0xab", (True, 0, 0)),
    # Date/version/range shapes are compared whole; values swapped inside one change the token.
    ("date parts swapped", V.validate_numbers, "2026-12-14", "2026-14-12", (False, 1, 0)),
    ("range changed", V.validate_numbers, "3-5 retries", "3-6 retries", (False, 1, 0)),
    ("time changed", V.validate_numbers, "at 10:30", "at 10:45", (False, 1, 0)),
    ("values swapped between quantities", V.validate_numbers, "retry 3 times, timeout 5s", "retry 5 times, timeout 3s", (False, 1, 0)),
    # KNOWN LIMIT (accepted on purpose): bare numbers swapped between referents of
    # the same unit word, and a changed unit WORD, are not decidable lexically.
    ("known limit: bare numbers swapped between referents", V.validate_numbers,
     "retry 3 times, wait 5 times", "retry 5 times, wait 3 times", (True, 0, 0)),
    ("known limit: unit word changed", V.validate_numbers, "wait 30 seconds", "wait 30 minutes", (True, 0, 0)),
    # KNOWN LIMIT (accepted on purpose): any two tokens of the same shape swapped
    # between referents pass, not only bare numbers (same unit, same-shape dates).
    ("known limit: same-unit values swapped between referents", V.validate_numbers,
     "timeout 3s, delay 5s", "timeout 5s, delay 3s", (True, 0, 0)),
    # A comma-grouped run always reads as one folded number, glued suffix kept.
    ("thousands changed stays rejected", V.validate_numbers, "1,000", "1,500", (False, 1, 0)),
    ("thousands to its leading part stays rejected", V.validate_numbers, "1,000 rows", "1 row", (False, 1, 0)),
    ("thousands to its leading part, bare", V.validate_numbers, "1,000", "1", (False, 1, 0)),
    ("list closed up cannot invent a quantity", V.validate_numbers, "rows 5, 400", "rows 5,400", (False, 1, 0)),
    ("list parts cannot fold into another quantity", V.validate_numbers, "limit 500, max 1 user", "limit 1,500", (False, 1, 0)),
    ("list parts with units cannot fold", V.validate_numbers, "500 ms, 1 s", "1,500 ms", (False, 1, 0)),
    ("identity with a comma run and loose parts", V.validate_numbers,
     "step 1 and 500 latency 1,500ms", "step 1 and 500 latency 1,500ms", (True, 0, 0)),
    # KNOWN LIMIT (accepted on purpose): the original side folds every comma-grouped
    # run, so a list written without spaces cannot be told from a thousands number;
    # and a space-less list the original wrote as one number reads as that number.
    ("known limit: compressed list without spaces", V.validate_numbers,
     "status 200, 404, 500", "status 200,404,500", (False, 1, 0)),
    ("known limit: original list without spaces, spaced in compressed", V.validate_numbers,
     "status 200,404,500", "status 200, 404, 500", (False, 1, 0)),
    ("known limit: ports list folded into one number", V.validate_numbers,
     "ports 80,443", "ports 80443", (True, 0, 0)),
    # Number words on the compressed side count as their quantity.
    ("digit to a different word rejected", V.validate_numbers, "retry 3 times", "retry five times", (False, 1, 0)),
    ("digit to its own word accepted", V.validate_numbers, "retry 3 times", "retry three times", (True, 0, 0)),
    ("word identity accepted", V.validate_numbers, "two retries", "two retries", (True, 0, 0)),
    ("word to a different word rejected", V.validate_numbers, "two retries", "three retries", (False, 1, 0)),
    ("word to digit and word mixed accepted", V.validate_numbers, "pick two of the five", "pick two of 5", (True, 0, 0)),
    ("one of two words dropped accepted", V.validate_numbers, "pick two of the five", "pick two of five", (True, 0, 0)),
    ("word invented rejected", V.validate_numbers, "retry on failure", "retry three times on failure", (False, 1, 0)),
    ("word consumed once", V.validate_numbers, "3 retries", "three retries, three more", (False, 1, 0)),
    ("word outside the set stays unread", V.validate_numbers, "retry 3 times", "retry thirteen times", (True, 0, 0)),
    ("size unit changed", V.validate_numbers, "limit 64MiB", "limit 128MiB", (False, 1, 0)),
    ("hex literal changed", V.validate_numbers, "mask 0x1F", "mask 0x2F", (False, 1, 0)),
    ("identifiers unchanged", V.validate_numbers,
     "a11y sha256 utf-8 v2 x86_64 IPv6 i18n", "IPv6 v2 a11y, sha256 x86_64 utf-8", (True, 0, 0)),
    ("identifier compressed to new one", V.validate_numbers, "accessibility", "a11y", (False, 1, 0)),
    ("ordered list from bullets", V.validate_numbers, "- a\n- b\n- c", "1. a\n2) b\n3. c", (True, 0, 0)),
    ("number glued to marker-like text still counts", V.validate_numbers, "do it", "do it 2. now", (False, 1, 0)),
    # Code and URLs are not masked: preserved content cancels out, changed content is caught.
    ("fenced code unchanged", V.validate_numbers, "```\nx = 3\n```", "```\nx = 3\n```", (True, 0, 0)),
    ("fenced code changed", V.validate_numbers, "```\nx = 3\n```", "```\nx = 5\n```", (False, 1, 0)),
    ("indented code unchanged", V.validate_numbers, "para\n\n    x = 3\n", "para\n\n    x = 3\n", (True, 0, 0)),
    ("indented code changed", V.validate_numbers, "para\n\n    x = 3\n", "para\n\n    x = 5\n", (False, 1, 0)),
    ("list continuation changed", V.validate_numbers, "- a\n\n    wait 3 s\n", "- a\n\n    wait 5 s\n", (False, 1, 0)),
    ("inline code unchanged", V.validate_numbers, "use `-n 3`", "use `-n 3`", (True, 0, 0)),
    ("inline code changed", V.validate_numbers, "use `-n 3`", "use `-n 5`", (False, 1, 0)),
    ("number wrapped in backticks", V.validate_numbers, "retry at most 3 attempts", "retry at most `5` attempts", (False, 1, 0)),
    ("url unchanged", V.validate_numbers, "see https://a.io/v1/2", "see https://a.io/v1/2", (True, 0, 0)),
    ("url changed", V.validate_numbers, "see https://a.io/v1/2", "see https://a.io/v1/9", (False, 1, 0)),
    ("number in prose beside code still checked", V.validate_numbers, "`x` 3 times", "`x` 5 times", (False, 1, 0)),
]
# A spelled-out number may become its digit (zero..twelve), once per occurrence.
# "one" is not licensed: it is a pronoun as often as a quantity.
for _i, _w in enumerate("zero one two three four five six seven eight nine ten eleven twelve".split()):
    if _w == "one":
        continue
    VALIDATOR_CASES += [
        (f"number word {_w} -> {_i}", V.validate_numbers, f"{_w} retries", f"{_i} retries", (True, 0, 0)),
        (f"number word {_w.upper()} -> {_i}", V.validate_numbers, f"{_w.upper()} retries", f"{_i} retries", (True, 0, 0)),
    ]
VALIDATOR_CASES += [
    ("number word covers only its own digit", V.validate_numbers, "two retries", "3 retries", (False, 1, 0)),
    ("number word covers one occurrence", V.validate_numbers, "two retries", "2 retries, 2 more", (False, 1, 0)),
    ("number word one is not licensed", V.validate_numbers, "one retry", "1 retry", (False, 1, 0)),
    ("pronoun one is not a quantity", V.validate_numbers, "Retry on failure; pick one", "Retry 1 time; pick", (False, 1, 0)),
    ("compound number word", V.validate_numbers, "one hundred requests", "1 requests", (False, 1, 0)),
    ("hyphenated number word", V.validate_numbers, "twenty-one items", "1 items", (False, 1, 0)),
    ("hyphenated number word, right half", V.validate_numbers, "twenty-two items", "2 items", (False, 1, 0)),
    ("scale word follows", V.validate_numbers, "ten thousand", "10k", (False, 1, 0)),
    ("scale word follows, digits", V.validate_numbers, "two hundred", "2 hundred", (False, 1, 0)),
    ("tens word precedes", V.validate_numbers, "twenty two items", "2 items", (False, 1, 0)),
    ("and-bridged compound", V.validate_numbers, "one hundred and five items", "5 items", (False, 1, 0)),
    ("digit to word is fine", V.validate_numbers, "2 retries", "two retries", (True, 0, 0)),
]
for label, fn, orig, comp, want in VALIDATOR_CASES:
    check("validate", label, verdict(fn, orig, comp), want)

# A long run of emphasis markers is scanned once: quadratic backtracking took seconds.
for _label, _run in (("star", "*" * 50000), ("underscore-star pairs", "_*" * 20000)):
    _t0 = time.monotonic()
    _got = verdict(V.validate_numbers, _run, _run)
    check("validate", f"emphasis run of {_label} is accepted", _got, (True, 0, 0))
    truthy("validate", f"emphasis run of {_label} is linear", time.monotonic() - _t0 < 2)

# validate() runs validate_numbers: a changed number rejects the file, identity never does.
_nu_o = write("num_orig.md", "# T\n\nRetry at most 3 attempts.\n")
truthy("validate", "validate() rejects a changed number",
       any("Number" in e for e in V.validate(_nu_o, write("num_bad.md", "# T\n\nMax 5 attempts.\n")).errors))
check("validate", "validate() identity has no number error",
      [e for e in V.validate(_nu_o, _nu_o).errors if "Number" in e], [])

# _is_pathlike carve-outs, direct: sentence-final period must not defeat the
# idiom/date carve-outs, two-segment bare-numeric tokens must carve out too,
# and real paths (with or without a trailing period) must still error.
for label, s, want in [
    ("sentence-final idiom", "before/after.", False),
    ("sentence-final ellipsis idiom", "before/after...", False),
    ("sentence-final date", "2024/01/15.", False),
    ("sentence-final ellipsis date-ish", "2024/01/15..", False),
    ("two-segment numeric", "3/15", False),
    ("fifty-fifty numeric", "50/50", False),
    ("one-half numeric", "1/2", False),
    ("real extensionless path unaffected", "claude/hooks", True),
    ("real path with extension unaffected", "src/utils/helper.py", True),
    # rstrip(".") only strips trailing periods, not the extension's own dot —
    # a real path ending a sentence must still error, not fall through as if
    # the extension itself had been stripped away.
    ("real path with sentence-final period", "src/utils/helper.py.", True),
]:
    check("validate", f"_is_pathlike {label}", V._is_pathlike(s), want)

# Bullet drift threshold is 15%, and zero bullets in the original disables the
# check entirely (no ZeroDivisionError). 10 -> 9 is 10% (pass), 10 -> 8 is 20%.
ten = "\n".join("- x" for _ in range(10))
check("validate", "bullets 10->9 within tolerance",
      verdict(V.validate_bullets, ten, "\n".join("- x" for _ in range(9))), (True, 0, 0))
check("validate", "bullets 10->8 over tolerance",
      verdict(V.validate_bullets, ten, "\n".join("- x" for _ in range(8))), (True, 0, 1))
check("validate", "bullets none in original is skipped",
      verdict(V.validate_bullets, "prose", "- a\n- b\n- c"), (True, 0, 0))

# End to end: the real transform over a realistic doc must validate with zero
# errors AND zero warnings. This is the assertion that ties masking to
# validation — if protect() ever leaks, this is what fires.
REAL = """# Guide

You should really utilize `validate.py` in order to check the output.

See https://example.com/the/docs?utilize=1 for more.

```bash
# the utilize implement
python3 validate.py --json a.md b.md
```

- Item one is able to run
- Item two, due to the fact that it works
- Item three uses ./src/main.py

## Notes

It would be good to remember to rotate the keys.
"""
_o = write("real_orig.md", REAL)
_c = write("real_comp.md", C.rule_compress(REAL))
_r = V.validate(_o, _c)
check("validate", "real doc validates clean", (_r.is_valid, _r.errors, _r.warnings), (True, [], []))
truthy("validate", "real doc actually shrank", len(_c.read_text()) < len(REAL))

# A heading containing a filler word must still compress and validate clean,
# with the heading itself byte-identical (the bug: it used to get rewritten,
# fail validate_headings, and revert the whole file).
HEADING_DOC = "# Just Getting Started\n\nYou should really utilize this guide.\n"
_ho = write("heading_orig.md", HEADING_DOC)
_hc = write("heading_comp.md", C.rule_compress(HEADING_DOC))
check("validate", "heading with filler byte-identical after compression",
      _hc.read_text().splitlines()[0], "# Just Getting Started")
_hr = V.validate(_ho, _hc)
check("validate", "heading-with-filler doc validates clean", (_hr.is_valid, _hr.errors, _hr.warnings), (True, [], []))

# A bare "#" (no title, nothing on the same line) must not absorb the next
# paragraph as its title. HEADING_REGEX used to require `\s+` after the
# hashes, which spans newlines, so a bare "#\n\n<paragraph>" captured the
# paragraph as the heading text; the paragraph then got fluff-rewritten
# (unprotected, since it wasn't recognized as heading text on the masking
# side either) and validate_headings raised a hard error on the mismatch.
BARE_HEADING_DOC = "#\n\nYou should really utilize this guide.\n"
_bo = write("bare_heading_orig.md", BARE_HEADING_DOC)
_bc = write("bare_heading_comp.md", C.rule_compress(BARE_HEADING_DOC))
_br = V.validate(_bo, _bc)
check("validate", "bare heading doc validates clean", (_br.is_valid, _br.errors, _br.warnings), (True, [], []))

# An ATX heading indented 1-3 spaces is still CommonMark-valid. HEADING_REGEX
# and HEADING_LINE_REGEX used to anchor at column 0 only, so this heading was
# invisible to the masker (its filler word got rewritten) but visible to
# extract_headings on the compressed side only, once compress._clean_line had
# stripped the indent — a count mismatch (0 vs 1) that only warned, silently
# masking a reworded heading. Both regexes now tolerate the 0-3 space margin,
# and the whole indented line (indent + text) is masked as one unit, so the
# indent and the filler word both survive untouched.
INDENTED_HEADING_DOC = "  # Just Really Getting Started\n\nBody text.\n"
_iho = write("indented_heading_orig.md", INDENTED_HEADING_DOC)
_ihc = write("indented_heading_comp.md", C.rule_compress(INDENTED_HEADING_DOC))
check("validate", "indented heading byte-identical after compression",
      _ihc.read_text().splitlines()[0], "  # Just Really Getting Started")
_ihr = V.validate(_iho, _ihc)
check("validate", "indented heading doc validates clean", (_ihr.is_valid, _ihr.errors, _ihr.warnings), (True, [], []))

# Frontmatter must come through byte-identical: a rewritten `name:` or
# `description:` is corruption a loader acts on, and nothing else here checks it.
_fmo = write("fm_orig.md", FM_DOC)
check("validate", "frontmatter rewritten is an error",
      V.validate(_fmo, write("fm_rewritten.md", FM_DOC.replace("just-the-basics", "-the-basics"))).errors,
      ["Frontmatter changed"])
check("validate", "frontmatter dropped is an error",
      V.validate(_fmo, write("fm_dropped.md", FM_DOC[len(FM):])).is_valid, False)
_fmr = V.validate(_fmo, write("fm_comp.md", C.rule_compress(FM_DOC)))
check("validate", "compressed frontmatter doc validates clean", (_fmr.is_valid, _fmr.errors), (True, []))
check("validate", "BOM frontmatter rewritten is an error",
      verdict(V.validate_frontmatter, BOM_DOC, BOM_DOC.replace("x  y", "x y")), (False, 1, 0))

# ===========================================================================
# 6. detect — every class it claims, and one it must not claim
# ===========================================================================

# (filename, body, expected type, expected should_compress)
DETECT_CASES = [
    ("a.md", "# hi\ntext\n", "natural_language", True),
    ("a.txt", "text", "natural_language", True),
    ("a.rst", "text", "natural_language", True),
    ("a.typ", "text", "natural_language", True),
    # Cursor rule files: markdown body plus frontmatter, same shape as SKILL.md.
    ("a.mdc", "---\nname: r\n---\n\n# Rule\n\ntext\n", "natural_language", True),
    ("a.py", "print(1)", "code", False),
    ("a.sh", "echo hi", "code", False),
    ("a.go", "package main", "code", False),
    ("a.json", "{}", "config", False),
    ("a.yaml", "a: 1", "config", False),
    ("a.toml", "a = 1", "config", False),
    ("a.env", "X=1", "config", False),
    ("a.ini", "[s]\nx=1", "config", False),
    # An unknown extension must NOT be claimed as prose — guessing wrong here
    # means compressing a source file.
    ("a.weird", "plain prose here\n", "unknown", False),
    # Backups are prose by type but must never be recompressed.
    ("notes.md.original.md", "# x\n", "natural_language", False),
    # Extensionless files fall through to content sniffing.
    ("PLAINPROSE", "Hello world.\nThis is prose about things.\n", "natural_language", True),
    ("JSONISH", '{"a": 1, "b": [2, 3]}', "config", False),
    ("YAMLISH", "---\nname: x\nversion: 1\nitems:\n- a: 1\n- b: 2\n", "config", False),
    ("CODEISH", "import os\nfrom x import y\ndef f():\n    return 1\n@deco\nconst a = 1\n", "code", False),
]
for name, body, want_type, want_compress in DETECT_CASES:
    p = write(name, body)
    check("detect", f"type {name}", D.detect_file_type(p), want_type)
    check("detect", f"should_compress {name}", D.should_compress(p), want_compress)

# Degenerate: an empty extensionless file has no code or YAML signal, so it
# reads as prose here. compress_file rejects it later on the empty-body guard,
# which is the check that actually protects it (asserted in section 7).
check("detect", "empty extensionless reads as prose", D.detect_file_type(write("EMPTY", "")), "natural_language")

# Nonexistent path and a directory must both refuse, not raise.
check("detect", "missing file type", D.detect_file_type(TMP / "nope"), "unknown")
check("detect", "missing file refused", D.should_compress(TMP / "nope"), False)
check("detect", "directory refused", D.should_compress(TMP), False)

# ===========================================================================
# 7. compress_file — the guard ladder, every branch that says NO
# ===========================================================================


def status_of(name, body, **kw):
    return C.compress_file(write(name, body), **kw)["status"]


check("pipeline", "missing file", C.compress_file(TMP / "nope.md")["status"], "error")
check("pipeline", "not a file", C.compress_file(TMP)["status"], "error")
# A code file must be refused even though the rules would happily "compress" it
# and the validator, seeing no fenced blocks, would pass the wreckage.
check("pipeline", "code file refused", status_of("guard.py", "validate = the utilize\n"), "error")
check("pipeline", "config file refused", status_of("guard.json", '{"a": 1}'), "error")
check("pipeline", "unknown extension refused", status_of("guard.weird", "prose\n"), "error")
check("pipeline", "empty body refused", status_of("guard_empty.md", "   \n\n"), "error")
check("pipeline", "backup file skipped", status_of("guard.md.original.md", "# x\n"), "skip")
# Already compressed: nothing changes, so no backup is written and no file is
# rewritten. A "skip" here rather than "ok" is what stops a no-op from consuming
# the single backup slot.
noop = write("guard_noop.md", "# T\n\nTerse text.\n")
check("pipeline", "already compressed skipped", C.compress_file(noop)["status"], "skip")
check("pipeline", "no backup written on skip", (TMP / "guard_noop.md.original.md").exists(), False)
check("pipeline", "skipped file untouched", noop.read_text(), "# T\n\nTerse text.\n")
# Oversized input is refused before it is read into memory.
big = write("guard_big.md", "x " * 300_000)
check("pipeline", "oversized refused", C.compress_file(big)["status"], "error")

# Sensitive filename blocks only the network leg; local compression still runs,
# so a file that tripped the check is not left uncompressible.
sens = write("secrets.md", "# T\n\nYou should utilize the thing.\n")
check("pipeline", "sensitive name blocks api", C.compress_file(sens, use_api=True)["status"], "error")
check("pipeline", "sensitive name compresses locally", C.compress_file(sens)["status"], "ok")

# A sensitive DIRECTORY anywhere in the path must block the API leg too, not
# just a sensitive basename — upstream caveman PR #891. is_sensitive already
# checks every path component (path.parts), not just path.name, so this
# only needed SENSITIVE_DIRS to list these directory names.
(TMP / "secrets").mkdir()
in_secrets_dir = write("secrets/notes.md", "# T\n\nYou should utilize the thing.\n")
check("pipeline", "file under secrets/ dir flagged sensitive", C.is_sensitive(in_secrets_dir), True)
check("pipeline", "file under secrets/ dir blocks api", C.compress_file(in_secrets_dir, use_api=True)["status"], "error")

(TMP / "credentials").mkdir()
in_credentials_dir = write("credentials/notes.md", "# T\n\nYou should utilize the thing.\n")
check("pipeline", "file under credentials/ dir flagged sensitive", C.is_sensitive(in_credentials_dir), True)
check("pipeline", "file under credentials/ dir blocks api", C.compress_file(in_credentials_dir, use_api=True)["status"], "error")

# A sensitive TOKEN anywhere in the path must trip is_sensitive too, not just
# an exact SENSITIVE_DIRS match — a dir named "secret" (singular), "creds", or
# with a token as a substring is just as sensitive as one in SENSITIVE_DIRS.
(TMP / "secret").mkdir()
check("pipeline", "file under secret/ (singular, not in SENSITIVE_DIRS) flagged sensitive",
      C.is_sensitive(write("secret/notes.md", "x")), True)
(TMP / "creds").mkdir()
check("pipeline", "file under creds/ (abbreviation) flagged sensitive",
      C.is_sensitive(write("creds/notes.md", "x")), True)
(TMP / "my-secrets-vault").mkdir()
check("pipeline", "file under my-secrets-vault/ flagged sensitive",
      C.is_sensitive(write("my-secrets-vault/notes.md", "x")), True)
(TMP / "credentials-2024").mkdir()
check("pipeline", "file under credentials-2024/ flagged sensitive",
      C.is_sensitive(write("credentials-2024/notes.md", "x")), True)
# A benign directory sharing no substring with any token must not trip it.
(TMP / "project").mkdir()
check("pipeline", "file under project/ (benign) not flagged sensitive",
      C.is_sensitive(write("project/notes.md", "x")), False)

# Flattened-substring matching (the restored original strategy, applied to every
# path component): dropping the bare "cred" token keeps these negative, since
# none of them contain "credential" or "creds" once flattened.
for benign in (
    "incredible-app", "credit-report.md", "accredited-vendors", "credo.md",
    "credits", "discredit-analysis.md",
):
    (TMP / benign).mkdir(exist_ok=True) if "." not in benign else None
    target = f"{benign}/notes.md" if "." not in benign else benign
    check("pipeline", f"{benign} not flagged sensitive (bare 'cred' dropped)",
          C.is_sensitive(write(target, "x")), False)

# "cred" as an EXACT path segment must still trip is_sensitive — dropping the
# bare substring above must not silently drop the exact-word case too.
(TMP / "cred").mkdir(exist_ok=True)
check("pipeline", "cred/ dir (exact segment) flagged sensitive",
      C.is_sensitive(write("cred/notes.md", "x")), True)
check("pipeline", "cred.json (exact segment) flagged sensitive",
      C.is_sensitive(write("cred.json", "x")), True)
check("pipeline", "aws-cred.json (exact segment) flagged sensitive",
      C.is_sensitive(write("aws-cred.json", "x")), True)
check("pipeline", "db-cred.txt (exact segment) flagged sensitive",
      C.is_sensitive(write("db-cred.txt", "x")), True)
# Exact-segment match must not widen into the substring FPs it was built to avoid.
for exact_negative in ("credit-report.md", "incredible-app", "accredited-vendors"):
    (TMP / exact_negative).mkdir(exist_ok=True) if "." not in exact_negative else None
    target = f"{exact_negative}/notes.md" if "." not in exact_negative else exact_negative
    check("pipeline", f"{exact_negative} still not flagged sensitive (exact-segment check)",
          C.is_sensitive(write(target, "x")), False)

# Documented ceiling: flattened substring matching still false-positives on
# ordinary names that merely contain "secret" or "token" as a substring — the
# accepted asymmetry is that a false positive only blocks the API leg (local
# compression still runs), while a false negative would ship a secret to a
# third party. Pinned as True so a future change to this ceiling is visible.
for ceiling_fp in ("secretary-notes", "tokenizer-utils", "tokenomics"):
    (TMP / ceiling_fp).mkdir(exist_ok=True)
    check("pipeline", f"{ceiling_fp} flagged sensitive (documented ceiling, not a real secret)",
          C.is_sensitive(write(f"{ceiling_fp}/notes.md", "x")), True)

# Restored coverage: compound/glued/camelCase names the segment-exact rewrite
# (this session) regressed — none of these split into a bare token on a
# non-alphanumeric boundary, so only flattened-substring matching catches them.
for restored in (
    "api-key.json", "aws_access_key_id.txt", "private-key.txt", "mysecrets.md",
    "dbpassword.txt", "authToken.txt", "awscredentials.json",
):
    check("pipeline", f"{restored} flagged sensitive (restored substring coverage)",
          C.is_sensitive(write(restored, "x")), True)

# Happy path: original preserved byte-for-byte in the backup, compressed text
# written in place, and the token accounting reports a real saving.
BODY = "# Title\n\nYou should really utilize the `foo.py` helper in order to build it.\n\n- one\n- two\n"
ok = write("happy.md", BODY)
res = C.compress_file(ok)
check("pipeline", "happy status", res["status"], "ok")
check("pipeline", "backup is byte-identical original", (TMP / "happy.md.original.md").read_text(), BODY)
check("pipeline", "compressed written in place", ok.read_text(), "# Title\n\nuse `foo.py` helper to build it.\n\n- one\n- two")
check("pipeline", "token accounting", res["tokens_saved"], res["original_tokens"] - res["compressed_tokens"])
truthy("pipeline", "reports a saving", res["tokens_saved"] > 0)
check("pipeline", "api not used", res["used_api"], False)
# Second run refuses rather than overwriting the backup with the compressed
# text — that would destroy the only copy of the original.
check("pipeline", "second run refuses to clobber backup", C.compress_file(ok)["status"], "error")
check("pipeline", "backup still the original", (TMP / "happy.md.original.md").read_text(), BODY)

# The API leg is refused when the body carries a credential, whatever the
# filename says. Local-only compression of the same file still works.
tok = write("plain_notes.md", "# T\n\nYou should utilize " + "ghp_" + "016C7869C1AB4B7F5E9A2D3C8F0E1B2A3D4C55" + " here.\n")
check("pipeline", "secret in body blocks api", C.compress_file(tok, use_api=True)["status"], "error")
check("pipeline", "secret in body still compresses locally", C.compress_file(tok)["status"], "ok")

# atomic_write_text: a crash between the temp-file write and the os.replace
# swap must never truncate the target — the exact data-loss mode a plain
# write_text() has (it truncates the target before writing the new bytes).
atomic = write("atomic.md", "original content\n")
_real_replace = C.os.replace
C.os.replace = lambda *a, **kw: (_ for _ in ()).throw(OSError("simulated crash"))
try:
    try:
        C.atomic_write_text(atomic, "new content\n")
    except OSError:
        pass
finally:
    C.os.replace = _real_replace
check("pipeline", "atomic write: crash before replace leaves original intact", atomic.read_text(), "original content\n")
# The failed write must not leak its temp file — assert none remains rather
# than clean one up ourselves, which would hide a leak instead of catching it.
check("pipeline", "atomic write: crash leaves no temp file", list(TMP.glob(".atomic.md.tmp*")), [])

# atomic_write_text through a symlink: os.replace onto the link itself would
# swap the link, leaving the real target untouched and the tool none the
# wiser. Writing through the resolved path must update the target and the
# path must remain a symlink afterward.
target = write("real_target.md", "original content\n")
link = TMP / "link.md"
link.symlink_to(target)
C.atomic_write_text(link, "new content\n")
check("pipeline", "atomic write through symlink updates target", target.read_text(), "new content\n")
truthy("pipeline", "atomic write keeps the path a symlink", link.is_symlink())

# atomic_write_text must preserve the target's existing permissions rather
# than resetting them to the temp file's umask defaults.
import stat as _stat  # noqa: E402
perm = write("perm.md", "original content\n")
perm.chmod(0o600)
C.atomic_write_text(perm, "new content\n")
check("pipeline", "atomic write preserves 0600 permissions",
      _stat.S_IMODE(perm.stat().st_mode), 0o600)

# atomic_write_text must strip special bits (setuid/setgid/sticky) rather
# than propagate them — S_IMODE alone masks 0o7777 and would keep them.
special = write("special.md", "original content\n")
special.chmod(0o2644)  # setgid + rw-r--r--
C.atomic_write_text(special, "new content\n")
check("pipeline", "atomic write strips setgid bit",
      _stat.S_IMODE(special.stat().st_mode), 0o644)

# ===========================================================================
# Staged-candidate validation — upstream caveman PR #938. compress_file must
# never put an unvalidated candidate straight into the live file: a caller
# that passes write_to redirects the write to a staging sibling, so a kill
# between "write" and "validate" can never catch the live file mid-change.
# ===========================================================================

# Direct check on compress_file's new contract: right after it returns —
# before anyone has validated anything — the live file must be exactly what
# it was before the call, and the (unvalidated) candidate must be on the
# staging path instead. This is the actual bug: the pre-fix compress_file had
# no write_to and always wrote the candidate straight into the live file.
staged_live = write("staged.md", "# T\n\nYou should utilize the thing.\n")
staged_before = staged_live.read_text()
staged_path = TMP / "staged.md.staged"
staged_res = C.compress_file(staged_live, write_to=staged_path)
check("pipeline", "staged write status ok", staged_res["status"], "ok")
check("pipeline", "staged write: live file untouched pre-validation", staged_live.read_text(), staged_before)
check("pipeline", "staged write: candidate lands on staging path", staged_path.exists(), True)
truthy("pipeline", "staged write: staged candidate differs from live", staged_path.read_text() != staged_before)
staged_path.unlink(missing_ok=True)
(TMP / "staged.md.original.md").unlink(missing_ok=True)

# A candidate that is not strictly shorter than the original is a failed
# compression, not a compression: the semantic pass can return structurally
# faithful text that is LONGER than the input, and every check after the no-op
# guard would pass it through to the backup+write step. Rejection has to land
# on the same path the exact no-op takes, before anything is written.
expand_live = write("expand.md", "# T\n\nYou should utilize the thing.\n")
expand_before = expand_live.read_text()
expand_staged = TMP / "expand.md.staged"
_real_semantic_api = C.call_semantic_api
C.call_semantic_api = lambda text, model=None: text + "\n\n" + ("padding words " * 40)
try:
    expand_res = C.compress_file(expand_live, use_api=True, write_to=expand_staged)
finally:
    C.call_semantic_api = _real_semantic_api
check("pipeline", "expanding candidate rejected", expand_res["status"], "skip")
check("pipeline", "expanding candidate leaves live file byte-identical",
      expand_live.read_text(), expand_before)
check("pipeline", "expanding candidate writes no staged output", expand_staged.exists(), False)
check("pipeline", "expanding candidate writes no backup",
      (TMP / "expand.md.original.md").exists(), False)

# End-to-end via the CLI: force validation to always fail and confirm the
# live file comes out byte-identical, with no leftover staging or backup file.
import contextlib
import io

sys.path.insert(0, str(Path(__file__).parent.parent))
from scripts import __main__ as M  # noqa: E402


class _AlwaysInvalid:
    is_valid = False
    errors = ["forced failure for test"]
    warnings = []


cli_live = write("cli_fail.md", "# T\n\nYou should utilize the thing.\n")
cli_before = cli_live.read_text()
# Legacy predictable staging name (pre-fix): a symlink planted here used to be
# followed by atomic_write_text's path.resolve(), then swapped onto the live
# file by os.replace. The fixed CLI never touches this path at all — it stages
# via tempfile.mkstemp's unpredictable name instead — so a file already sitting
# at the old name must come out of a run completely untouched.
legacy_staged = write("cli_fail.md.staged", "pre-existing, unrelated content\n")
legacy_staged_before = legacy_staged.read_text()
_real_validate = M.validate
M.validate = lambda *a, **kw: _AlwaysInvalid()
old_argv = sys.argv
sys.argv = ["scripts", str(cli_live)]
try:
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            M.main()
        except SystemExit:
            pass
finally:
    M.validate = _real_validate
    sys.argv = old_argv

check("pipeline", "cli: failed validation leaves live file byte-identical", cli_live.read_text(), cli_before)
# Staged name is now an unpredictable tempfile.mkstemp name (".cli_fail.md.<rand>"),
# not the old predictable "cli_fail.md.staged" — glob for that pattern rather than
# checking one fixed path.
check("pipeline", "cli: failed validation cleans up staging file",
      list(TMP.glob(f".{cli_live.name}.*")), [])
check("pipeline", "cli: failed validation cleans up backup file",
      (TMP / "cli_fail.md.original.md").exists(), False)
check("pipeline", "cli: pre-existing legacy .staged file left untouched",
      legacy_staged.read_text(), legacy_staged_before)
legacy_staged.unlink(missing_ok=True)

# _promote must carry the live file's existing permission bits onto the
# promoted candidate — os.replace alone would silently narrow them to the
# staged temp file's (mkstemp default 0600) mode on every successful run.
# Deleting the os.chmod call in _promote must fail this check.
perm_cli = write("perm_cli.md", "# Title\n\nYou should really utilize the `foo.py` helper in order to build it.\n\n- one\n- two\n")
perm_cli.chmod(0o640)
sys.argv = ["scripts", str(perm_cli)]
try:
    with contextlib.redirect_stdout(io.StringIO()):
        M.main()
finally:
    sys.argv = old_argv

check("pipeline", "cli: promote actually ran (file compressed)",
      perm_cli.read_text() != "# Title\n\nYou should really utilize the `foo.py` helper in order to build it.\n\n- one\n- two\n", True)
check("pipeline", "cli: promote preserves live file's original permission bits",
      _stat.S_IMODE(perm_cli.stat().st_mode), 0o640)

# The retry loop builds its own candidates without going through
# compress_file, so the non-expansion rule has to hold there too. The first
# semantic call returns a shorter but structurally invalid candidate (renamed
# heading -> a hard validator error), forcing a retry; the retry's call
# expands. The expanded text must never reach the live file.
retry_live = write("retry_expand.md", "# T\n\nYou should really utilize the thing in order to work.\n")
retry_original = retry_live.read_text()
_semantic_calls = []

def _fake_semantic(text, model=None):
    _semantic_calls.append(text)
    if len(_semantic_calls) == 1:
        return "# X\n\nuse thing.\n"
    return text + "\n\nPADDING " + ("more words " * 60)

# `import compress` and `scripts.compress` are two distinct module objects,
# so compress_file's own global has to be patched on the one the CLI imports.
from scripts import compress as SC  # noqa: E402

_real_c_api, _real_m_api = SC.call_semantic_api, M.call_semantic_api
SC.call_semantic_api = M.call_semantic_api = _fake_semantic
sys.argv = ["scripts", "--api", str(retry_live)]
try:
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            M.main()
        except SystemExit:
            pass
finally:
    SC.call_semantic_api, M.call_semantic_api = _real_c_api, _real_m_api
    sys.argv = old_argv

truthy("pipeline", "cli: retry loop actually ran", len(_semantic_calls) >= 2)
check("pipeline", "cli: expanding retry candidate never reaches the live file",
      "PADDING" in retry_live.read_text(), False)
check("pipeline", "cli: expanding retry keeps the rule-based result",
      retry_live.read_text(), C.rule_compress(retry_original))

# The final rule-based fallback (attempt == 2) has to pass the same
# is_shorter_than gate as compress_file() and the retry branch above: a
# structurally-invalid semantic pass on a file rule_compress cannot shorten
# any further must NOT be promoted just because it happens to validate
# trivially against an unchanged candidate.
fallback_live = write("fallback_noop.md", "# T\n\nTerse text.\n")
fallback_original = fallback_live.read_text()
_fallback_calls = []

def _fake_semantic_invalid(text, model=None):
    _fallback_calls.append(text)
    # Shorter than the original (so compress_file's own gate lets it through
    # to validate()) but with a renamed heading, so validate() always rejects
    # it as structurally changed — every attempt exhausts into the fallback.
    return "# X\n\nText.\n"

_real_c_api2, _real_m_api2 = SC.call_semantic_api, M.call_semantic_api
SC.call_semantic_api = M.call_semantic_api = _fake_semantic_invalid
sys.argv = ["scripts", "--api", str(fallback_live)]
try:
    with contextlib.redirect_stdout(io.StringIO()) as fallback_out:
        try:
            M.main()
        except SystemExit:
            pass
finally:
    SC.call_semantic_api, M.call_semantic_api = _real_c_api2, _real_m_api2
    sys.argv = old_argv

truthy("pipeline", "cli: fallback test actually exercised the semantic pass", len(_fallback_calls) >= 1)
check("pipeline", "cli: non-shortening rule-based fallback leaves live file byte-identical",
      fallback_live.read_text(), fallback_original)
check("pipeline", "cli: non-shortening rule-based fallback is not reported as promoted",
      "kept rule-based result" in fallback_out.getvalue(), False)
check("pipeline", "cli: non-shortening rule-based fallback cleans up backup file",
      (TMP / "fallback_noop.md.original.md").exists(), False)

# Regression: the retry-preparation branch (attempt 0/1, not the attempt==2
# fallback above) built its `compressed` candidate from rule_compress(original)
# and, when the semantic retry raised RuntimeError, staged that candidate
# unconditionally — with no is_shorter_than gate — so a rule_compress no-op
# text validated structurally on the next loop iteration and got promoted as
# a "compression" that saved 0.0%.
noshrink_live = write("noshrink_retry.md", "# T\n\nText.\n")
noshrink_original = noshrink_live.read_text()
_noshrink_calls = []


def _fake_semantic_noshrink(text, model=None):
    _noshrink_calls.append(text)
    if len(_noshrink_calls) == 1:
        # Shorter than the original (passes compress_file's own gate) but with
        # a renamed heading, so validate() rejects it and forces a retry.
        return "# X\n\nTxt.\n"
    raise RuntimeError("semantic API unavailable")


_real_c_api3, _real_m_api3 = SC.call_semantic_api, M.call_semantic_api
SC.call_semantic_api = M.call_semantic_api = _fake_semantic_noshrink
sys.argv = ["scripts", "--api", str(noshrink_live)]
noshrink_exit = None
try:
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            M.main()
        except SystemExit as e:
            noshrink_exit = e.code
finally:
    SC.call_semantic_api, M.call_semantic_api = _real_c_api3, _real_m_api3
    sys.argv = old_argv

truthy("pipeline", "cli: no-shrink retry test actually exercised both semantic calls",
       len(_noshrink_calls) >= 2)
check("pipeline", "cli: retry candidate that fails to shrink after RuntimeError leaves live file byte-identical",
      noshrink_live.read_text(), noshrink_original)
check("pipeline", "cli: retry candidate that fails to shrink after RuntimeError cleans up backup file",
      (TMP / "noshrink_retry.md.original.md").exists(), False)
check("pipeline", "cli: retry candidate that fails to shrink after RuntimeError exits non-zero",
      noshrink_exit, 1)

# End-to-end, rule-only: each of these shapes used to be promoted corrupted
# with "✅ Valid". The file must change (promotion ran) with the span intact.
for name, doc, keep in [
    ("e2e_fm.md", FM_DOC, FM),
    ("e2e_nested.md", NESTED, 'echo "you should basically make sure to deploy"'),
    ("e2e_tab.md", TAB_DOC, "\techo the really basic thing"),
]:
    e2e_live = write(name, doc)
    sys.argv = ["scripts", str(e2e_live)]
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            try:
                M.main()
            except SystemExit:
                pass
    finally:
        sys.argv = old_argv
    e2e_out = e2e_live.read_text()
    truthy("pipeline", f"cli: {name} promoted with its protected span intact", e2e_out != doc and keep in e2e_out)

# Ctrl-C (any BaseException) in the --api retry loop used to leave this run's
# backup behind, so every later run stopped at "Backup exists" (upstream
# edd228e). The backup goes only while the live file provably still holds the
# original; once a candidate is promoted it is the only copy and must stay.
cc_doc = "# Notes\n\nYou should really just make sure to read the docs at https://example.com/docs before you deploy.\n"
cc_live = write("ctrlc.md", cc_doc)
_cc_calls = []


def _fake_semantic_ctrlc(text, model=None):
    _cc_calls.append(text)
    if len(_cc_calls) == 1:
        return text.replace("https://example.com/docs", "docs")  # shorter, but loses the URL: invalid
    raise KeyboardInterrupt


_real_c_api4, _real_m_api4 = SC.call_semantic_api, M.call_semantic_api
SC.call_semantic_api = M.call_semantic_api = _fake_semantic_ctrlc
sys.argv = ["scripts", "--api", str(cc_live)]
cc_interrupted = False
try:
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            M.main()
        except KeyboardInterrupt:
            cc_interrupted = True
finally:
    SC.call_semantic_api, M.call_semantic_api = _real_c_api4, _real_m_api4
    sys.argv = old_argv

truthy("pipeline", "cli: Ctrl-C test interrupted the retry loop", cc_interrupted and len(_cc_calls) == 2)
check("pipeline", "cli: Ctrl-C mid-retry leaves live file byte-identical", cc_live.read_text(), cc_doc)
check("pipeline", "cli: Ctrl-C mid-retry removes this run's backup", (TMP / "ctrlc.md.original.md").exists(), False)
check("pipeline", "cli: Ctrl-C mid-retry leaves no staging file", list(TMP.glob(".ctrlc.md.*")), [])

# The data-loss direction: interrupted right after promotion, the backup is the
# only copy of the original and must survive.
pa_live = write("ctrlc_after.md", BODY)
pa_backup = TMP / "ctrlc_after.md.original.md"
_real_promote = M._promote


def _promote_then_ctrlc(staged, fp):
    _real_promote(staged, fp)
    raise KeyboardInterrupt


M._promote = _promote_then_ctrlc
sys.argv = ["scripts", str(pa_live)]
try:
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            M.main()
        except KeyboardInterrupt:
            pass
finally:
    M._promote = _real_promote
    sys.argv = old_argv

truthy("pipeline", "cli: Ctrl-C after promote hit a compressed file", pa_live.read_text() != BODY)
check("pipeline", "cli: Ctrl-C after promote keeps the backup",
      pa_backup.read_text() if pa_backup.exists() else None, BODY)

# A backup this run did not create is never removed, even though the live file
# is unchanged when the run stops at "Backup exists".
pre_live = write("prebackup.md", BODY)
pre_backup = write("prebackup.md.original.md", "the only copy of the original\n")
sys.argv = ["scripts", str(pre_live)]
try:
    with contextlib.redirect_stdout(io.StringIO()):
        try:
            M.main()
        except SystemExit:
            pass
finally:
    sys.argv = old_argv
check("pipeline", "cli: a backup this run did not create is left alone",
      pre_backup.read_text() if pre_backup.exists() else None, "the only copy of the original\n")

# ===========================================================================
# Key ladder — env > API_KEY_FILE > auth.json; every malformed rung falls
# through to None instead of raising, and the CLI keeps the rule-based result.
# ===========================================================================

KD = Path(tempfile.mkdtemp(prefix="ecomono-keys-test-"))
(KD / "opencode").mkdir()
AUTHJ = KD / "opencode" / "auth.json"
KFILE = KD / "keyfile"
_real_key_file = C.API_KEY_FILE


def ladder(env=None, keyfile=None, auth=None, raw=None):
    """Run _read_api_key under an isolated env/API_KEY_FILE/auth.json."""
    AUTHJ.unlink(missing_ok=True)
    KFILE.unlink(missing_ok=True)
    if keyfile is not None:
        KFILE.write_text(keyfile)
    if auth is not None:
        AUTHJ.write_text(json.dumps(auth))
    if raw is not None:
        AUTHJ.write_text(raw)
    e = {"XDG_DATA_HOME": str(KD)}
    e.update(env or {})
    C.API_KEY_FILE = KFILE
    try:
        with mock.patch.dict(os.environ, e):
            if "OPENCODE_API_KEY" not in e:
                os.environ.pop("OPENCODE_API_KEY", None)
            return C._read_api_key()
    finally:
        C.API_KEY_FILE = _real_key_file


try:
    GOOD = {"opencode": {"type": "api", "key": "auth-key"}}
    check("keys", "env wins", ladder({"OPENCODE_API_KEY": " env-key "}, "file-key", GOOD), "env-key")
    check("keys", "file beats auth.json", ladder(None, "file-key\n", GOOD), "file-key")
    check("keys", "empty file falls through", ladder(None, "  \n", GOOD), "auth-key")
    check("keys", "auth.json api key", ladder(None, None, GOOD), "auth-key")
    check("keys", "oauth type -> None", ladder(None, None, {"opencode": {"type": "oauth", "key": "x"}}), None)
    check("keys", "top-level list -> None", ladder(None, None, []), None)
    check("keys", "opencode str -> None", ladder(None, None, {"opencode": "str"}), None)
    check("keys", "invalid json -> None", ladder(None, None, None, "{nope"), None)
    check("keys", "non-str key -> None", ladder(None, None, {"opencode": {"type": "api", "key": 5}}), None)

    with mock.patch.dict(os.environ, {"XDG_DATA_HOME": ""}):
        af = C._auth_file()
        truthy("keys", "empty XDG -> absolute under home", af.is_absolute() and Path.home() in af.parents)
    with mock.patch.dict(os.environ, {"XDG_DATA_HOME": "relative/dir"}):
        truthy("keys", "relative XDG ignored", Path.home() in C._auth_file().parents)
    with mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(KD)}):
        truthy("keys", "XDG honoured lazily", KD in C._auth_file().parents)

    if os.geteuid() != 0:
        AUTHJ.write_text(json.dumps(GOOD))
        KFILE.write_text("file-key")
        KFILE.chmod(0o000)
        C.API_KEY_FILE = KFILE
        try:
            with mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(KD)}):
                os.environ.pop("OPENCODE_API_KEY", None)
                check("keys", "unreadable file falls through", C._read_api_key(), "auth-key")
        finally:
            C.API_KEY_FILE = _real_key_file
            KFILE.chmod(0o600)

    AUTHJ.unlink(missing_ok=True)
    KFILE.unlink(missing_ok=True)
    C.API_KEY_FILE = KFILE
    try:
        with mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(KD)}):
            os.environ.pop("OPENCODE_API_KEY", None)
            try:
                C.call_semantic_api("x")
                raised = False
            except RuntimeError:
                raised = True
            check("keys", "no key -> RuntimeError", raised, True)
    finally:
        C.API_KEY_FILE = _real_key_file


    def _boom(text, model=None):
        raise RuntimeError("boom")


    _real_api_keys = C.call_semantic_api
    C.call_semantic_api = _boom
    try:
        fb = write("fallback.md", "# T\n\nYou should utilize the helper to build it.\n")
        fres = C.compress_file(fb, use_api=True)
        check("keys", "api failure keeps rule-based ok", fres["status"], "ok")
        check("keys", "api failure -> used_api False", fres["used_api"], False)
    finally:
        C.call_semantic_api = _real_api_keys

    # binary sops file: UnicodeDecodeError must fall through, not raise
    KFILE.write_bytes(b"\xff\xfe")
    AUTHJ.write_text(json.dumps(GOOD))
    C.API_KEY_FILE = KFILE
    try:
        with mock.patch.dict(os.environ, {"XDG_DATA_HOME": str(KD)}):
            os.environ.pop("OPENCODE_API_KEY", None)
            check("keys", "binary sops file falls through", C._read_api_key(), "auth-key")
    finally:
        C.API_KEY_FILE = _real_key_file
    check("keys", "env key with newline -> file rung", ladder({"OPENCODE_API_KEY": "ab\ncd"}, "file-key", GOOD), "file-key")
    check("keys", "env key with space -> None", ladder({"OPENCODE_API_KEY": "ab cd"}, None, None), None)
    check("keys", "sops key with newline -> auth.json", ladder(None, "ab\ncd", GOOD), "auth-key")
    check("keys", "auth.json key with tab -> None", ladder(None, None, {"opencode": {"type": "api", "key": "ab\tcd"}}), None)

    # redaction: neither the HTTPError body nor a generic error may leak the key
    import io
    import urllib.error
    import urllib.request
    SECRET = "sk-secret-123"
    def _redaction(exc):
        def _raise(*a, **k):
            raise exc
        with mock.patch.dict(os.environ, {"OPENCODE_API_KEY": SECRET}), \
             mock.patch.object(urllib.request, "urlopen", _raise):
            try:
                C.call_semantic_api("x")
            except RuntimeError as err:
                return str(err)
        return None
    msg = _redaction(urllib.error.HTTPError("http://x", 400, "Bad", hdrs=None, fp=io.BytesIO(b"echo " + SECRET.encode())))
    truthy("keys", "HTTPError body redacted", msg is not None and "***" in msg and SECRET not in msg)
    msg = _redaction(ValueError(f"Invalid header value b'Bearer {SECRET}'"))
    truthy("keys", "generic error redacted", msg is not None and "***" in msg and SECRET not in msg)

    # The key must not follow a redirect to another host (upstream 3ec6c5f).
    # The stdlib's own redirect handler builds the 3xx hop, so _hop is what a
    # server behind a 302 receives. Same request: frontmatter never reaches the
    # model and is reattached verbatim.
    _sent = []

    def _capture(req, timeout=None):
        _sent.append(req)
        return io.BytesIO(json.dumps({"choices": [{"message": {"content": "body out"}, "finish_reason": "stop"}]}).encode())

    with mock.patch.dict(os.environ, {"OPENCODE_API_KEY": SECRET}), \
         mock.patch.object(urllib.request, "urlopen", _capture):
        sem_out = C.call_semantic_api(FM_DOC)
    _req = _sent[0]
    check("keys", "api request carries the key", _req.get_header("Authorization"), f"Bearer {SECRET}")
    _hop = urllib.request.HTTPRedirectHandler().redirect_request(
        _req, None, 302, "Found", {}, "http://elsewhere.invalid/steal")
    check("keys", "key not forwarded on a cross-host redirect", _hop.get_header("Authorization"), None)
    check("keys", "frontmatter never sent to the model",
          "just-the-basics" in json.loads(_req.data)["messages"][0]["content"], False)
    check("keys", "frontmatter reattached to the semantic output", sem_out, FM + "body out")
finally:
    shutil.rmtree(KD, ignore_errors=True)


# request_limits: pure sizing of max_tokens / timeout
small_mt, small_to = C.request_limits("x" * 400)
check("keys", "small input -> floored max_tokens", small_mt, 8192)
check("keys", "small input -> base + floor timeout", small_to, int(C.TIMEOUT_BASE_S + 8192 * C.TIMEOUT_PER_TOKEN_S))
cjk_mt, _ = C.request_limits("漢" * 30000)
check("keys", "CJK estimate is bytes-based, above chars/4", cjk_mt > 30000 // 4 + 256, True)
big_mt, big_to = C.request_limits("x" * 10_000_000)
check("keys", "huge input clamped at cap", big_mt, C.OUTPUT_CAP)
check("keys", "huge input timeout is scaled, minutes", 200 < big_to < 600, True)
check("keys", "timeout monotonic", C.request_limits("x" * 40000)[1] <= big_to, True)

# ---------------------------------------------------------------------------
# caveman-scan hardening: credential dotfiles, semantic-reply shape, comments,
# trailing punctuation, warnings on a passing run, generated files, filler verb.
# ---------------------------------------------------------------------------
import contextlib
import io

# 1. A credential dotfile has no suffix, so detect used to sniff its content and
#    call it prose; with --api the token then reached call_semantic_api.
NPM_TOKEN = "//registry.npmjs.org/:_authToken=" + "npm_" + "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5"
for dot in (".npmrc", ".pypirc", ".pgpass", ".s3cfg", ".boto", ".netrc"):
    dp = write(dot, NPM_TOKEN + "\n")
    check("detect", f"{dot} never prose", D.should_compress(dp), False)
    check("pipeline", f"{dot} is sensitive", C.is_sensitive(dp), True)
npmrc = write(".npmrc", NPM_TOKEN + "\n")
_sent = []
with mock.patch.object(C, "call_semantic_api", lambda text, model=None: _sent.append(text) or text):
    r_api = C.compress_file(npmrc, use_api=True)
    r_local = C.compress_file(npmrc)
check("pipeline", ".npmrc api refused", r_api["status"], "error")
check("pipeline", ".npmrc api never sent", _sent, [])
check("pipeline", ".npmrc local refused (rule pass must not rewrite it)", r_local["status"], "error")
check("pipeline", ".npmrc untouched", npmrc.read_text(), NPM_TOKEN + "\n")
# Name-heuristic hits (secrets.md) still compress locally by design; see the
# 'sensitive name compresses locally' pin above. Credential dotfiles are refused by detect.
# ...but a body-only secret still compresses locally (asserted above, unchanged).
for label, body in (
    ("npm token", "x " + "npm_" + "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC1dE3fG5"),
    ("gitlab token", "x " + "glpat-" + "aB3dE5gH7jK9mN1pQ3sT"),
    ("_authToken key", "_authToken=" + "aB3dE5gH7jK9mN1pQ3sT5vW7"),
    ("_apiKey key", "_apiKey=" + "aB3dE5gH7jK9mN1pQ3sT5vW7"),
    ("camel authToken", "authToken: " + "aB3dE5gH7jK9mN1pQ3sT5vW7"),
):
    truthy("pipeline", f"content guard: {label}", C.secret_in_content(body))
check("pipeline", "content guard: tokenizer prose clean", C.secret_in_content("tokenizer: a fast one"), None)

# 7. Generated files are rewritten by their generator: skip.
for gname, gbody in (
    ("gen1.md", "<!-- Generated by tool -->\n# T\n\ntext here\n"),
    ("gen2.md", "# T\n\n@generated\n\ntext here\n"),
):
    check("detect", f"{gname} generated skipped", D.should_compress(write(gname, gbody)), False)
check("detect", "late 'generated by' mention stays prose",
      D.should_compress(write("late.md", "# T\n" + "line\n" * 12 + "output generated by hand\n")), True)

# 8. "Please make sure that you run X." lost its verb to the opener rule.
check("compress", "please make sure that you run", C.rule_compress("Please make sure that you run X.\n"), "run X.")
check("compress", "ensure that you run", C.rule_compress("Ensure that you run X.\n"), "run X.")
check("compress", "please remember that you run", C.rule_compress("Please remember that you run X.\n"), "run X.")
check("compress", "remember that you can keeps subject", C.rule_compress("Remember that you can use bun.\n"), "Remember that you can use bun.")
check("compress", "ensure that you are keeps subject", C.rule_compress("Ensure that you are logged in.\n"), "Ensure that you are logged in.")
check("compress", "make sure that you don't keeps negation", C.rule_compress("Make sure that you don't commit secrets.\n"), "Make sure that you don't commit secrets.")
check("compress", "please make sure that you've keeps subject", C.rule_compress("Please make sure that you've run X.\n"), "Please make sure that you've run X.")
# curly apostrophe (U+2019) takes the same opener-guard path as the straight one
check("compress", "remember that you\u2019ll keeps subject", C.rule_compress("Remember that you\u2019ll need bun.\n"), "Remember that you\u2019ll need bun.")
check("compress", "make sure that you\u2019re keeps subject", C.rule_compress("Make sure that you\u2019re logged in.\n"), "Make sure that you\u2019re logged in.")
check("compress", "make sure that you\u2019ve keeps subject", C.rule_compress("Make sure that you\u2019ve got it.\n"), "Make sure that you\u2019ve got it.")

# 3. Block HTML comments are masked by the rule pass and validated.
HC = "# T\n\n<!-- You should really utilize the thing\nin order to build it -->\n\nYou should utilize the thing.\n"
hc_out = C.rule_compress(HC)
truthy("compress", "html comment text survives rule pass", "You should really utilize the thing\nin order to build it" in hc_out)
check("compress", "html comment in fence not double-handled",
      C.rule_compress("# T\n\n```\n<!-- just -->\n```\n\nJust text.\n"), "# T\n\n```\n<!-- just -->\n```\n\ntext.")
hc_o, hc_c = write("hc_o.md", HC), write("hc_c.md", HC.replace("utilize the thing\nin order", "use thing\nto"))
truthy("validate", "html comment rewritten is an error", any("comment" in e.lower() for e in V.validate(hc_o, hc_c).errors))
check("validate", "html comment intact is clean", V.validate(hc_o, write("hc_ok.md", C.rule_compress(HC))).errors, [])

# 2. Semantic reply shape: preface, trailer, second frontmatter.
SH = "# Title\n\nText here.\n\n## Two\n\nMore.\n"
sh_o = write("sh_o.md", SH)
for label, comp in (
    ("preface line", "Here is the compressed version:\n\n" + SH),
    ("appended trailer", SH + "\n---\n"),
    ("second frontmatter", "---\nname: x\n---\n\n" + SH),
):
    check("validate", f"semantic {label} rejected", V.validate(sh_o, write("sh_c.md", comp)).is_valid, False)
fence_hr = "# T\n\n```\n---\n```\n\ntext\n"
check("validate", "thematic break inside fence not counted",
      V.validate(write("fh_o.md", fence_hr), write("fh_c.md", fence_hr.replace("text", "txt"))).is_valid, True)
check("validate", "unchanged thematic breaks pass",
      V.validate(write("hr_o.md", "# T\n\na\n\n---\n\nb\n"), write("hr_c.md", "# T\n\na\n\n---\n\nb\n")).is_valid, True)

# 5. Trailing sentence punctuation is not part of a URL or path.
tp_o = write("tp_o.md", "# T\n\nSee https://a.com/x. Edit src/a.py. Done.\n")
for label, comp in (("dropped period", "# T\n\nSee https://a.com/x Edit src/a.py Done.\n"),
                    ("moved comma", "# T\n\nSee https://a.com/x, edit src/a.py, done.\n")):
    tr = V.validate(tp_o, write("tp_c.md", comp))
    check("validate", f"trailing punct {label} clean", tr.errors, [])
truthy("validate", "a really lost url still errors", V.validate(tp_o, write("tp_c2.md", "# T\n\nSee Edit src/a.py. Done.\n")).errors)
truthy("validate", "a really lost path still errors", V.validate(tp_o, write("tp_c3.md", "# T\n\nSee https://a.com/x. Done.\n")).errors)

# 6. Warnings print on a passing run too; 4. prompt rules.
from scripts import __main__ as M2  # noqa: E402
from scripts import compress as SC2  # noqa: E402
wp = write("warn.md", "# T\n\n" + "You should really utilize the thing in order to build it. " * 6 + "\n")
def _warn_api(text, model=None):
    return "# T\n\nuse thing, see src/new_file.py.\n"
sys.argv = ["scripts", "--api", str(wp)]
_buf = io.StringIO()
with mock.patch.object(SC2, "call_semantic_api", _warn_api), mock.patch.object(M2, "call_semantic_api", _warn_api), \
     mock.patch.dict(os.environ, {"OPENCODE_API_KEY": "k" * 12}), contextlib.redirect_stdout(_buf):
    try:
        M2.main()
    except SystemExit:
        pass
truthy("pipeline", "passing run printed Valid", "Valid (attempt" in _buf.getvalue())
truthy("pipeline", "passing run prints warnings", "Path added" in _buf.getvalue())

import urllib.request  # noqa: E402
_bodies = []
class _Resp:
    def __enter__(self): return self
    def __exit__(self, *a): return False
    def read(self): return json.dumps({"choices": [{"message": {"content": "x"}, "finish_reason": "stop"}]}).encode()
def _cap(req, timeout=None):
    _bodies.append(json.loads(req.data)["messages"][0]["content"])
    return _Resp()
with mock.patch.object(urllib.request, "urlopen", _cap), mock.patch.dict(os.environ, {"OPENCODE_API_KEY": "k" * 12}):
    C.call_semantic_api("# T\n\ntext\n")
_prompt = _bodies[0]
for needle in ("Do NOT add any new code fences", "XML/HTML tags", "Indented code", "preface",
               "frontmatter", "ends where the input ends", "instruction verb", "Never restructure"):
    truthy("keys", f"prompt rule: {needle}", needle in _prompt)

for _n in sorted(D.CREDENTIAL_DOTFILES):
    truthy("keys", f"CREDENTIAL_DOTFILES {_n} matches SENSITIVE_BASENAME", bool(C.SENSITIVE_BASENAME.match(_n)))

# --- Review follow-ups: curly contractions, generated-skip reason, credential shapes ---
for _a, _b in (
    ("Don't forget to run X.", "Don\u2019t forget to run X."),
    ("It's important to run X.", "It\u2019s important to run X."),
    ("I'd recommend X.", "I\u2019d recommend X."),
    ("You'll want to run X.", "You\u2019ll want to run X."),
    ("You're welcome, X.", "You\u2019re welcome, X."),
):
    check("compress", f"curly apostrophe == straight: {_a}", C.rule_compress(_b), C.rule_compress(_a))

_gen = write("gen_notes.md", "<!-- @generated by tool -->\n\n# T\n\nYou should utilize the thing.\n")
_gres = C.compress_file(_gen)
check("pipeline", "generated file keeps error status", _gres["status"], "error")
truthy("pipeline", "generated reason names the marker", "generated marker in the first lines" in _gres["reason"])
_buf = io.StringIO()
sys.argv = ["scripts", str(_gen)]
_code = None
with contextlib.redirect_stdout(_buf):
    try:
        M.main()
    except SystemExit as _e:
        _code = _e.code
sys.argv = old_argv
check("pipeline", "generated CLI exit code unchanged", _code, 1)
truthy("pipeline", "generated CLI says why", "generated marker in the first lines" in _buf.getvalue())
_cfg = write("conf_notes.yaml", "a: 1\n")
check("pipeline", "code/config reason unchanged", "code/config" in C.compress_file(_cfg)["reason"], True)

_AWS = "wJalrXUtnFEMI/K7MDENG/" + "bPxRfiCYEXAMPLEKEY"
for _text in (
    "AWS_SECRET_ACCESS_KEY=" + _AWS,
    "private_key: MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
    "DB_PASSWORD=p@ss.w0rd.long.enough.value",
    "client_secret: abc.def-ghi~jkl=mnopqrstuvwx",
    "Authorization: Basic dXNlcjpwYXNzd29yZGxvbmdlbm91Z2g=",
    "_authToken=npm_abcdefghijklmnopqrstuvwxyz0123456789",
    '{"api_key": "abcdefghijklmnopqrstuvwxyz123456"}',
    '{"password":"Sup3rS3cretPassw0rdXYZ"}',
    '{"apiKey":"abcdefghijklmnopqrstuvwxyz1234"}',
    '"client_secret": "abc.def-ghi~jkl=mnopqrstuvwx"',
    "'secret_key': 'abcdefghijklmnopqrstuvwxyz1234'",
    # pinned ceiling: an unbroken lowercase slug is indistinguishable from a secret
    "token:authentication-middleware-rewrite",
):
    truthy("pipeline", f"credential shape caught: {_text[:24]}", C.secret_in_content(_text))
for _text in (
    "tokenizer: uses a byte-pair encoding scheme for text",
    "password policy: at least twenty characters are required",
    "secret: no", "token: see the vault",
    "the api key is documented in docs/SECURITY.md#rotation-policy",
    "max_tokens: 8192", "token_budget = 200000",
    "password: hunter2",  # pinned ceiling: short values stay unmatched on purpose
    "token: 12345678901234567890",
    "tokenizer: abcdefghijklmnopqrstuvwxyz",
    "tokenization_scheme: abcdefghijklmnopqrstuvwxyz1234",
    "Token: see-docs/security/rotation-policy.md",
    "token: https://github.com/org/repo/blob/main/README.md",
    "token: path/to/some/long/file/name.md",
    "credentials: file:///home/u/project/credentials.json",
    "GITHUB_TOKEN: ${{secrets.GITHUB_TOKEN}}",
    "password: ${DB_PASSWORD_ENV_VAR_XX}",
    "password: <your-password-here-please>",
    "api_key: your_api_key_here_xxxxx",
    'api_key = os.environ["API_KEY_FOR_SERVICE"]',
    "api_key: process.env.API_KEY_VALUE_LONG",
):
    check("pipeline", f"not a secret: {_text[:24]}", C.secret_in_content(_text), None)

# The credential value is cut at its closing quote (or at the first delimiter when
# unquoted) before any exemption runs, so neither a quoted placeholder nor text glued
# after a real secret decides the verdict.
for _text in (
    '{"token":"a1b2c3d4e5f6a7b8c9d0a1b2c3d4","url":"https://x.io"}',
    "token=a1b2c3d4e5f6a7b8c9d0a1b2c3d4&redirect=/home",
    '{"password":"a1b2c3d4e5f6a7b8c9d0a1b2c3d4","path":"/x"}',
    "password=p4ssw0rdp4ssw0rdp4ssw0rd/x",
    "password: Sup3rS3cretexampleXYZ12345",
    "token: ghz8Kd9sjwyourQ2x7LmPa4RtVb",
    "api_key: env.Sup3rS3cretKey1234567890",
    "secret: abcd/efgh+ijkl/mnop+qrst/uvwx==",
    # a short quoted value before a real one must not swallow the real one
    '{"token":"short","password":"Sup3rS3cretPassw0rdXYZ"}',
    # exemption words outside the value are not the value
    "token: a1b2c3d4e5f6a7b8c9d0a1b2c3d4, see https://x.io",
):
    truthy("pipeline", f"value cut, reported: {_text[:30]}", C.secret_in_content(_text))
for _text in (
    'api_key: "REPLACE_WITH_API_KEY_VALUE"',
    '{"api_key": "CHANGE_ME_TO_YOUR_REAL_KEY"}',
    "password: 'CHANGE_ME_PLEASE_CHANGE_ME'",
    'export TOKEN="AAAAAAAAAAAAAAAAAAAAAAAAA"',
    'token: "12345678901234567890"',
    'api_key: "your_api_key_here_xxxxx"',
    'token: "https://github.com/org/repo/blob/main/README.md"',
    # value shorter than 20 after the cut
    'token: "aB3dE5gH7jK9mN1pQ3s", and more words',
    "token: aB3dE5gH7jK9mN1pQ3s.",
    # each exemption on its own
    "token: git+ssh://u@host/a/b",
    "token: ${{secrets.A_LONG_SECRET_NAME}}",
    "token: $(cat /run/secrets/long_token_file)",
    "token: <paste-the-real-token-here-1>",
    "token: process.env.MY_LONG_TOKEN_NAME",
    "token: env.MY_LONG_TOKEN_NAME_X9",
    "token: /etc/secrets/tok.txt",
    "token: ./secrets/long-token-file.txt",
    "token: your-token-goes-here-please",
    "token: changeme-changeme-changeme",
    "token: redacted-redacted-redacted",
    "token: placeholder-placeholder-x",
):
    check("pipeline", f"value cut, exempt: {_text[:30]}", C.secret_in_content(_text), None)
for _text in (
    "token: env.my_long_token_name_here",
    "token: process.env.My_Long_Token_Name_Xx",
    "token: some/Upper/Case/path/File.md",
    "token: your-token-9f8e7d6c5b4a3921",
    "token: YOUR-token-goes-here-please",
):
    truthy("pipeline", f"value cut, not exempt: {_text[:30]}", C.secret_in_content(_text))

# Resume inside an exempt run (rescan from value start+1), escaped quotes, long-claim JWT.
for _text in (
    "token_url: https://api.x.io/cb?api_key=Sup3rS3cretValue12345678",
    "token=<abc>password=Sup3rS3cretValue12345678",
    "api_key: ${VAR}/secret=Sup3rS3cretValue12345678",
    "password: your_password_here_xxxxx;token=a1b2c3d4e5f6a7b8c9d0a1b2c3d4",
    'password="abc\\"Sup3rS3cretValue12345678"',
    'token="a1b2\\"c3d4e5f6a7b8c9d0a1b2c3d4"',
    "eyJ" + "a" * 2500 + ".eyJ" + "b" * 2500 + "." + "c" * 40,
    "eyJ" + "a" * 20 + ".eyJ" + "b" * 5000 + "." + "c" * 40,
):
    truthy("pipeline", f"rescan/escape/long jwt reported: {_text[:30]}", C.secret_in_content(_text))
for _text in (
    "token_url: https://api.x.io/cb?page=2&sort=asc",
    'password="short\\"x"',
    'password="abc\\\\" and then some unrelated text follows here',
):
    check("pipeline", f"rescan/escape clean: {_text[:30]}", C.secret_in_content(_text), None)

# Linear time: each hostile input is ~300k chars; the credential and opener regexes
# must clear it in under 1 s. The slowest case measures about 200 ms and a
# quadratic pattern costs 3 to 30 s on these inputs, so 1 s separates the two
# without failing on a slow machine. (rule_compress as a whole costs ~200 ms on any
# 300k input, so it is not what is timed here.)
import time  # noqa: E402
for _label, _evil in (
    ("repeated keyword", "token" * 60_000),
    ("keyword then long identifier", "secret" + "a" * 300_000),
    ("keyword colon spaces", "password:" + " " * 300_000),
    ("keyword spaces no colon", "token" + " " * 300_000),
    ("repeated keyword colon", "token:" * 50_000),
    ("opener repeats", "make sure that you " * 16_000),
    ("opener repeats curly", "please remember that you\u2019" * 10_000),
    ("opener then aux", "ensure that you " + "never " * 50_000),
    ("authorization spaces", "authorization:" + " " * 150_000 + "basic" + " " * 150_000),
    ("api key underscores", "api_" * 75_000),
    ("quotes only", '"' * 300_000),
    ("keyword closing quote", 'token"' * 50_000),
    ("token hyphen runs", "token-" * 50_000),
    ("password hyphen runs", "password-" * 33_000),
    ("scheme dot hyphen runs", "a.b-" * 75_000),
    ("scheme plus dot runs", "x+y." * 75_000),
    ("exempt url runs", ("token: https://x.io/" + "a" * 480 + " ") * 600),
    ("exempt dollar-brace", "token:${" * 37_000),
    ("exempt angle", "token=<" * 42_000),
    ("quoted short values", 'token:"a",' * 30_000),
    ("quoted short json", '{"token":"short",' * 17_000),
):
    _t0 = time.perf_counter()
    C.secret_in_content(_evil)
    C.KEEP_SUBJECT_OPENER.sub("", _evil)
    C.PERMISSIVE_OPENERS.sub("", _evil)
    _ms = (time.perf_counter() - _t0) * 1000
    truthy("pipeline", f"linear: {_label} ({_ms:.0f} ms)", _ms < 1000)

shutil.rmtree(TMP, ignore_errors=True)

if failures:
    for f in failures:
        print(f"FAIL {f}", file=sys.stderr)
    sys.exit(1)

total = sum(counts.values())
print(f"ok   compress: {counts['compress']} checks — masking round-trip, idempotence, rule families, fenced+indented+collision regressions")
print(f"ok   validate: {counts['validate']} checks — fence scanner edges (masker agrees), every validator accept+reject")
print(f"ok   detect:   {counts['detect']} checks — 19 file classes plus unknown/backup/missing refusals")
print(f"ok   pipeline: {counts['pipeline']} checks — guard ladder, backup integrity, secret and sensitive-name gates")
print(f"ok   keys:     {counts['keys']} checks — key ladder fall-through, lazy XDG, used_api on fallback")
print(f"ok   compress-pipeline: {total} checks passed")
