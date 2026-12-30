---
name: idd-spec-audit
description: Semantic audit of the IDD instruction corpus for leaked session context, cross-file contradictions, fresh-memory completability gaps, automation blockers, and restatement-discipline drift. On request it also compares statements in named docs pages with the instruction files and code. Use on request to audit .github/instructions, the issue-authoring skill bundle, and the installed agent entry files (CLAUDE.md, AGENTS.md, GEMINI.md, .github/copilot-instructions.md), or to audit docs pages for statements that no longer match the instructions or code. Read-only — never edits files or mutates issues.
---

# IDD Spec Audit

<!-- cspell:words soloscrum -->

`scripts/audit-docs.mjs` catches byte-level drift — sync-pair mismatches,
budgets, config-vs-instruction agreement — but not semantic drift: prose
that contradicts a sibling file, leaked session context, passages that
are not completable from a cold read, or wording that stalls an
autonomous step. This skill runs that check as N parallel LLM read
passes, adapted from `mew-ton/soloscrum`'s `define-pr-lifecycle` audit
model.

## Scope

- **Audit targets** (findings may cite these): `.github/instructions/**/*.md`
  (including `lite/`), the issue-authoring skill bundle at its
  installed location, and every agent entry file present in this
  installation (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`, and
  `.github/copilot-instructions.md`). All but the first are
  conditional on the adopter's own setup: onboarding creates each
  entry file unless the operator explicitly opted out of it, the
  issue-authoring companion is opt-in, and
  `.github/copilot-instructions.md` is touched only if it already
  existed — skip an audit target that does not exist in the current
  installation rather than fail the run over it. Cover every present
  entry file, not just `CLAUDE.md`: onboarding requires `CLAUDE.md`,
  `AGENTS.md`, and `GEMINI.md` to agree on repository-specific
  guidance, so a cross-file contradiction (R2) or a restatement-scope
  drift (R5) can land in any of them. Audit every target that does
  exist regardless of whether this installation happens to regenerate
  it from an upstream source (for example, this source repository
  regenerates `.github/instructions/**` from `idd-template/` via
  `audit/sync-manifest.json`) — this skill audits the corpus a worker
  session actually reads, not any upstream source, so being a
  regenerated target never exempts a file here.
- **Reference-only inputs** (read for R2/R4, never a finding target of
  R1 to R5): `docs/idd-concept-ownership.md` (R2's closed concept-index
  seed) and `docs/idd-autonomy-contract.md` (R4's reversible/irreversible
  classification baseline), both at `docs/` in an installed repository.
  Both are read in full every pass. R6 is the exception: a page that
  the request names for [R6](#r6--docs-statements-against-instructions-and-code)
  is an R6 target, whichever page it is.
- **R6 inputs** (R6 only): the docs pages that the request names are
  R6's targets. The other side of a statement is one of the audit
  targets above, the shipped helper source or its `--help` text, or a
  workflow or script file in this installation that the statement itself
  names by path or file name, which counts as shipped code (never this
  skill's own bundle or a generated mirror: the exclusions below still
  apply). Under `instructions-only` only the instruction files count. A
  finding may quote them. The state of an issue that a statement cites
  is read as context and is never a side.
- **Out of scope as an audit target / finding source**: this skill's
  own bundle wherever it is installed (`skills/idd-spec-audit/**` — the
  skill necessarily reads its own bundle, this `SKILL.md` and
  `references/report-template.md`, to run at all, but no finding ever
  cites a file there); any generated mirror tree in this installation,
  if one exists (for example, in this source repository, `.claude/**`,
  since every file there mirrors a canonical source elsewhere); and
  every other file under `docs/**` besides the two reference-only
  inputs above, except the pages a request names for
  [R6](#r6--docs-statements-against-instructions-and-code), which only
  R6 checks (summary docs rely on the files they cite by design, so R1
  to R5 never audit them).

## Rule sets

Run R1 to R5 on every pass; do not skip one to save time. Run R6 only
when the request asks for it (see
[R6](#r6--docs-statements-against-instructions-and-code)). A
finding names the rule set, the file, the line or section, and a short
quote of the offending text.

### R1 — leaked session context

Flag prose that reads as belonging to one session's transcript rather
than a durable spec: time-relative phrasing without an absolute anchor
("recently", "the issue we just fixed"), first-person session voice
("I noticed", "we decided earlier"), narration of an edit instead of a
stated rule ("changed this to require X"), or a workaround described in
prose with no tracking link back to the issue that motivated it.

### R2 — cross-file contradictions (closed v1 concept index)

Compare every in-scope file against every other in-scope file for a
direct contradiction over the same concept. Check only the concepts
below — this is a **closed v1 index**; do not add concepts to it while
auditing. Expanding the index is a spec change, not an in-audit
decision — file an issue instead of widening scope mid-run. The index
is finalized against IDD — Concept Ownership Matrix
(`docs/idd-concept-ownership.md`, `#1593`):

- claim-marker and activation-nonce semantics;
- advisory-convergence satisfaction;
- merge-gate order (F2/F2.5/F3);
- the "ready = absence of `status:*` labels" definition;
- phase-digest rules;
- forced-handoff marker semantics;
- the suitability/effort footer contracts.

### R3 — fresh-memory completability

Flag a passage that a worker session starting from a cold read (no
prior conversation, no memory of another file) could not complete:
an unresolved reference ("as described above" with no anchor), an
implied prerequisite never stated as a precondition, a missing exit
condition (a loop or wait with no stated end state), or a half-named
cross-reference (a phase or marker name used before it is defined).

### R4 — automation blockers (autonomy cross-check)

Cross-check every instruction that asks an agent to pause, confirm, or
escalate against IDD Autonomy Contract (`docs/idd-autonomy-contract.md`,
`#1592`)'s reversible/irreversible classification, using that table as
a comparison baseline rather than re-deriving it from prose — but not
as unconditionally authoritative: the contract's own derivation
disclaimer states that on any disagreement with an instruction file,
the instruction file wins and the contract is the one that needs
correcting:

- an instruction to "confirm with the user" (or equivalent) attached to
  a mutation the contract classifies **Reversible** is a finding only
  once the instruction's own described undo path confirms the mutation
  really is reversible — its named undo path means no confirmation
  gate is needed there;
- the same phrase attached to a mutation the contract classifies
  **Irreversible** is expected behavior and must never be flagged;
- when the table's classification looks wrong against the
  instruction's actual described behavior, do not flag the
  instruction as defective — `docs/idd-autonomy-contract.md` is out of
  scope as a finding target, so note the suspected contract drift
  outside this skill's normal finding flow instead (preventive; no
  observed incident yet — #2782). When the request names that page as
  an R6 target, R6 reports the contract drift as its own finding, but
  only for a statement of R6's four kinds.

A mutation with no row in the contract falls back to the contract's own
default (irreversible); that default governs the contract itself; do
not extend R4 to independently police no-row mutations beyond the two
cases above.

### R5 — restatement discipline (closed v1 concept index)

Flag a passage that restates a rule defined canonically elsewhere in
the corpus when the restatement's scope does not match the canonical
rule's scope: broader than the canonical rule, narrower than it, or
phrased as unconditional where the canonical rule is conditional (has
stated exceptions, applies only under a named runtime profile, or only
within a bounded phase range).

**Scope is the same closed v1 concept index R2 uses** — reuse the
exact list in [R2](#r2--cross-file-contradictions-closed-v1-concept-index)
above rather than introduce a second, open-ended index. A restatement
of a concept outside that index is out of R5's scope; do not flag it,
no matter how sloppily it is worded. This keeps R5 from treating every
emphatic sentence in the corpus as a finding — the rule exists to
catch a scope drift on the seven concepts already load-bearing enough
to have a closed index, not to police prose style generally.

**Preferred remedy**: cite the canonical section instead of restating
it inline. Prefer `See [<section>](<path>#<anchor>)` (or an equivalent
plain-text pointer to the file/section) over reproducing a
multi-clause rule's conditions in a second location — inline
restatement of a multi-clause rule is the exact failure mode this rule
set exists to catch, and the instruction bundles are already close to
their byte budgets, so citing is also the cheaper fix. Note the
preferred remedy in the finding so the reader does not have to
re-derive it.

### R6 — docs statements against instructions and code

R6 runs only when the request has a `--docs <path or glob>` argument or
names docs pages. A request with neither runs R1 to R5 as above, with
their scope and their closed concept index unchanged. R6 never reads all
of `docs/` by default, because a docs tree can run to megabytes: the
request says which pages to read, and a series of runs covers the rest
in parts. Sessions act on docs pages (phase files link to procedures in
them), and a byte-level check does not compare meaning, so a page that
has drifted from the files it describes goes unreported (observed
2026-12-30, issue `#5869`).

- **Targets**: the Markdown files under `docs/` that the request names,
  `docs/idd-concept-ownership.md` and `docs/idd-autonomy-contract.md`
  included. Skip a page, or a part of it, when a dated status
  paragraph directly under the page's title says that the page, or a
  part it names, is history. Skip a page that is absent from this
  installation, and a named path, or a glob match, that is not a
  Markdown file under `docs/`. When the named pages are more than one
  pass can read, read them in the order named (a glob in path order) and
  stop at the page the pass cannot read in full. A pass reads a page in
  full when it reads every part that is not skipped as history (a page
  skipped whole is not read), and it reports no finding from a page it
  did not read in full. A page is read when at least one pass read it in
  full, and the report gives the number of passes that read it (for
  example 2/3). A page that no pass read in full is not read, with one
  reason, the first that applies: history (if any pass found its status
  paragraph), absent, not a Markdown file under `docs/`, or else not
  reached, so that a later run can name it. The report lists every page
  or part it did not read, with the reason. If no named page was read,
  R6 did not run.
- **What it checks**: only a statement that can be true or false
  against another file. There are four kinds:
  - who may perform an action, or in which phase;
  - a default value, label name, configuration field, command name,
    option, or result value;
  - a list or sentence that claims to be complete ("only", "all",
    "every", "never", a "stable" list of values);
  - a sentence that says something is not shipped, not wired, or has no
    caller. Search the shipped code (helper source, or a workflow or
    script file that the statement names), the `--help` text of the
    selected profile, and the instruction files for the feature. An
    instruction file shows the feature present when it says that the
    feature exists or tells a session to use it; a passing mention does
    not. The sentence is a finding when the search shows the feature
    shipped, wired, or called, as the sentence denies. It stands, with
    no entry in the report, when the search covered shipped code and
    found none; the silence of `--help` text never clears it, because
    help text can omit a feature that the code handles. When the
    sentence cites an issue, also read the state of that issue (a read
    only). The state is context only: it never changes the outcome (an
    unreadable issue changes nothing) and is quoted only in an
    unverified entry. When the search found no sign of the feature,
    the instruction files do not decide it, and no shipped code covered
    the search (there is only `--help` text, or nothing, as under
    `instructions-only`), list the statement as unverified instead,
    with the issue's state if it was read. This is the one case the
    exclusion below does not drop. If code and an instruction file
    disagree about the feature, report that instead (next bullet).

  Leave out style, structure, and any statement that no file confirms
  or refutes. A statement that is true as written but leaves a case out
  is not a finding unless it claims to be complete; one that states as
  unconditional what another file makes conditional is a finding. R6
  does not widen the closed concept index of R2 and R5.
- **Which side is right**: quote both sides. Shipped code and the
  instruction files win over a docs page, so a page that disagrees with
  either is the finding, and a page that conflicts only with another
  docs page is not an R6 finding. When shipped code and an instruction
  file disagree with each other, report that instead, quote both, and
  choose no side, whichever of them the page matches. Where this
  installation has no helper source, compare with the `--help` text of
  the selected helper profile (the profiles are in
  `docs/idd-helper-scripts.md`, if installed). A term that the text
  lacks is no finding by itself, since help text can omit what the code
  handles. Under `instructions-only`, compare with the instruction files
  alone (a cited issue's state is still read, as context).
- **When the other side does not state the point**: for a statement of
  the first two kinds (an actor, a phase, a name, or a value), quote the
  passage that performs the thing and name the term it never uses, or
  state the search of instruction files or shipped code that found no
  such term (a search of `--help` text alone is not enough). For a
  completeness claim, quote the one case it leaves out. For a
  not-shipped, not-wired, or no-caller statement, quote the code or text
  that shows the feature shipped, wired, or called, as the statement
  denies. Do not quote a line that only shares the topic.

## Execution model

- Run **N parallel, independent, read-only** passes over the scope
  above (for R6, the pages the request names), skipping any Audit target
  absent from this installation (see the Scope section's
  conditional-target note). Default `N = 3`; accept a `--passes N`-style
  argument to adjust it.
- **Aggregate by union**, deduplicating findings that describe the same
  file/section/issue across passes. Annotate each surviving finding
  with `Appeared in: K/N` (how many of the N passes independently
  raised it) as **informational context only**.
- **Never apply a quorum filter.** A finding raised by only one pass is
  reported exactly like one raised by all N — sampling variance is not
  evidence of invalidity, and dropping low-`K` findings would silently
  discard true positives that one pass framed differently from the
  others.
- **Read-only, always.** This skill never edits an in-scope file and
  never opens, closes, comments on, or labels a GitHub issue. Route
  every finding back through the normal issue-authoring flow (see the
  `issue-authoring` skill) for a human or a later session to act on;
  when the issue-authoring companion is not installed (Scope's
  conditional-target note), route findings through this
  installation's normal manual issue-filing process instead.
- Write the aggregated result using
  [references/report-template.md](references/report-template.md).

## See also

- [references/report-template.md](references/report-template.md) for
  the report shape.
- IDD Autonomy Contract (`docs/idd-autonomy-contract.md`) — R4's
  comparison baseline; instruction files win on disagreement.
- IDD — Concept Ownership Matrix (`docs/idd-concept-ownership.md`) —
  R2's concept-index seed.
