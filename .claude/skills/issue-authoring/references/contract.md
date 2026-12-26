# Bundled Issue Authoring Contract

This file keeps the `issue-authoring` bundle usable when it is installed
or copied outside this repository root. In the source repository this
bundle is the canonical copy of the contract: edit
`skills/issue-authoring/references/contract.md`, never a generated copy.
An installed copy should not expect any file outside the bundle to be
present.

## Target marker prefix

**Prefix-first**: resolve the target repository's hidden marker prefix
before emitting _any_ authoring marker — `roadmap-id`, `blocked-by`,
`autopilot-suitability`, or `effort`. Resolve it once, up front, not as
an afterthought once a marker is already half-drafted.

- Use the prefix documented by the target repository's onboarding or
  IDD instructions.
- In this source repository the prefix is `idd-skill`, but installed
  bundles must not assume that value elsewhere. Never default to
  `idd-skill` in an installed bundle; use it only when the target
  repository actually configured that value.
- If the prefix is not discoverable from the repository docs or user
  context, stop and ask instead of emitting a guessed marker
  (preventive; no observed incident yet). A prefix the operator already
  confirmed during an onboarding hearing (Steps 1A-1C of
  `idd-template/ONBOARDING.md`) counts as a resolved value under "user
  context" — even before it is committed anywhere in the target
  repository's tree — and does not require asking again.

## Questions for operators

When an issue-authoring interview already needs a decision, assume the
operator is skilled in manual issue-driven development and GitHub Flow,
but unfamiliar with idd-skill-specific automation. Treat issue triage and
planning, branches, commits, pull requests, CI, reviews, and merges as
known. Explain the relevant idd-skill convention (for example, that
`## Candidate files` lists expected edit paths, and an unlisted path may
trigger the effort limit), say how the answer
changes the task, and request the exact action. When alternatives matter,
list each meaningful option with its main cost and recommend one. A current
explicit operator
instruction may specialize this presentation; otherwise use explicit
repository-local audience guidance, then this baseline. Repeated use alone
does not establish expertise or a standing preference (observed 2026-10-26
in issue `#4743`). Keep each question
self-contained and concise, without repeating context already present in
the same ask. This changes question wording only, not when
the workflow asks, who may approve, required evidence, or policy fields.

1. Put the exact reply needed in the first line.
2. Include only the context the decision needs, do not repeat context
   already present in the same message, and still explain enough to
   understand the request.
3. Explain each idd-skill-specific term needed for the decision in one
   plain line; the glossary in `AGENTS.md` covers only the six terms it lists.
4. If you offer options, list each with its main cost and place the one
   recommendation first.
5. Cite rules by heading, never by line number.

## Trigger policy

Use this bundle when direct implementation would skip the issue hygiene
that the IDD execution loop depends on.

Invoke it when one or more of the following are true:

- the request is too large or ambiguous for one reviewable change
- the likely solution needs decomposition into multiple atomic tasks
- dependencies or execution order must be made explicit before work can
  start safely
- the user wants a roadmap, issue breakdown, or parallelizable work
  plan

Skip it when all of the following are true:

- the task fits one reviewable change
- verification is already clear
- no roadmap, dependency marker, or issue split is needed
- the user did not ask for issue drafting first

## Stable phases

The bundle uses two stable phases. These names mirror the canonical
contract and should stay stable for copied bundles.

### 1. Intake and Clarification

In this phase, the agent:

- inspects the relevant code, docs, and existing issues
- identifies assumptions and ambiguity that affect issue quality
- runs a secondary critique pass before drafting
- asks the user only the questions that block safe issue drafting; for
  the two interactive cases in Human-dependency isolation, the question
  blocks publishing, so it is asked, unless the auto-decide branch there
  applies and takes the recommended option instead

The critique pass is agent-neutral: use a subagent or rubber-duck
reviewer when available, otherwise run an explicit self-critique
locally. When that reviewer is a subagent, prefer a
non-context-inheriting mechanism whenever the tool offers one, and
apply the same preference to any other no-mutation verification or
research dispatch. A context-inheriting mechanism, such as Claude
Code's `fork` subagent type, is a fallback only. A prose-only
restriction in the dispatch prompt does not reliably stop that
delegate from completing the calling session's broader task. Observed
2026-09-17, when a research-only verification subagent published a
roadmap and 4 child issues, and a read-only verification subagent
published another roadmap and 4 child issues and rewrote a personal
gist; and 2026-09-24/25, when a read-only fact-check subagent
published two drafted issues. issue #3448 records those incidents.
Clarification must be bounded; use the
repository-local
`issueAuthoring.maxClarificationRounds` value when available,
otherwise default to 3 rounds. If safe drafting is still impossible
after that, stop and report the remaining blockers instead of looping
indefinitely.

**Under-clarification stop rule.** If, after bounded clarification, you
still cannot name the concrete surface to edit or an objective
verification for a candidate task, apply the auto-decide branch in
Human-dependency isolation when it applies. When the branch does not apply
or can take no option, ask first for an interactive choice under the
interactive rule there; otherwise route it to `needs-decision` — do not
publish a confidently-vague `ready` issue.
Reliability over speed. This is distinct from the "Under-specified"
specificity band below: that band judges an already-drafted body's wording,
while this rule stops publication earlier, during Intake, before a body is even
drafted.

### 2. Decompose and Draft

In this phase, the agent:

- restates the clarified request in implementation-facing terms
- splits work into atomic tasks
- checks whether each task is suitable for autonomous execution
- reuses or extends existing issues before creating new ones
- drafts orphan issues, roadmap packages, sub-issues, or non-ready
  buckets as appropriate

**Scope stop rule.** Before drafting, if a request needs a change at three
or more independent call sites, or in two or more modules with separate
owners, stop drafting. Report sized options to the operator: a single fix, a
split into children, or a decision issue. Choose a roadmap only after the
operator answers. This rule runs before drafting. The over-scope split
threshold under Effort hint runs after drafting, and it is unchanged.

## Readiness buckets

Do not silently drop low-confidence or low-readiness work. Route each
candidate task into one stable bucket:

- **ready**: passes limited scope, clear verification, and autonomous
  completion
- **deferred**: plausible, but priority, timing, or decomposition is not
  strong enough for execution
- **needs-decision**: depends on a product, policy, or design choice
- **blocked-by-human**: waits on a person, credential, asset, or outside
  system
- **out-of-scope**: does not belong in the repository or skill scope

## Specificity target

Issue drafting should aim for a level of specificity where a
middle-tier cloud model can implement the task without drifting. This
is a practical drafting heuristic, not a hard model requirement. The
goal is to avoid both hidden assumptions that only a top-tier model can
infer and step-by-step runbooks that cost too much to author.

### Three specificity bands

| Band                | Practical signal                                                                                                          | Drafting response                                                                    |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------ |
| **Under-specified** | Stable execution likely depends on a frontier cloud model class                                                           | Add missing constraints, split scope, or make acceptance criteria more explicit      |
| **Target**          | A middle-tier cloud model class can implement the issue without drifting                                                  | Treat this as the preferred drafting target when the execution axes already pass     |
| **Over-specified**  | Even a lightweight local or compact cloud model class could follow the issue mechanically because it has become a runbook | Remove procedural micromanagement while keeping invariants, file anchors, and checks |

The capability tiers above are practical heuristics, not a fixed
compatibility matrix or runtime requirement.

### How the specificity target interacts with readiness

This heuristic does not replace the IDD execution axes:

- **Limited scope** still decides whether the work fits one issue or
  needs a roadmap.
- **Clear verification** still decides whether success is objectively
  checkable.
- **Autonomous completion** still decides whether the task can finish
  without outside coordination.

An issue can be specific yet still fail A4 or A4.5 because it is too
broad, not verifiable, or blocked on a human decision. Conversely, an
issue that passes those gates can still be under-specified if it leaves
too much implementation shape implicit. The drafting target is therefore
"ready and stable for a middle-tier model," not "maximally detailed."

## Executability gate for code spec-units

For a **code spec-unit** — a drafted unit whose acceptance criteria are
objectively executable (a script, function, or test the drafted issue
itself specifies) — an authoring session can validate the draft before
publishing by building a throwaway reference implementation against its
own stated acceptance check and accepting the draft only if that
reference implementation passes. This reuses the downstream execution
loop as an upstream ground-truth gate: it catches drafts whose
acceptance criteria are internally inconsistent, non-trivially
unsatisfiable, or otherwise not actually implementable, before a
downstream executor ever claims the issue. The reference implementation
is a discarded validation probe, never published — it does not cross the
Publication boundary below; only the drafted issue itself is published,
and building the probe does not start the IDD execution loop.

This is a **recommended practice for repositories or domains where a
drafted code spec-unit has an objectively executable acceptance
check**, not a change to this repository's own mechanical
`bin/idd-audit-authored-issue.mjs` checks or a new requirement on this
repository's own issue-authoring practice — most of this repository's
issues are multi-file engineering changes without a single executable
acceptance check to validate against.

- **Weak-model semantic self-review stays advisory.** When a weak
  authoring model reviews its own draft for semantic quality, treat the
  verdict as advisory only, never a hard veto on publishing — mirroring
  the narrow-question guidance for weak-model judgment calls in
  `docs/idd-workflow.md`'s Weak-model guardrails section.
- **Decompose and draft want different model traits.** Decomposition
  (judgment about scope and structure) tolerates a verbose reasoning
  model; the structured draft step (emitting the exact spec/acceptance-
  criteria block) is more reliable on a leaner, more literal model,
  whose chain-of-thought does not compete with the drafted block for
  token budget. Pick the model per sub-task, not per pipeline, when both
  are available.
- **Redraft and re-decomposition are limited rescue mechanisms, not
  reliable fixes.** A bounded redraft loop tends to re-roll rather than
  converge, because a weak author regenerates rather than incrementally
  fixes. Re-decomposing a repeatedly-failing unit is usually low-value
  too: most authoring failures are hard-but-atomic rather than
  over-broad, and splitting a hard-but-atomic unit tends to produce
  incoherent sub-units that do not recompose. Treat a code spec-unit
  that repeatedly fails this gate as a candidate for `needs-decision` or
  human/stronger-model authoring instead of looping indefinitely.

## Reuse-first issue policy

Before creating any new issue, check whether the work already has a
suitable home.

**Claim-state precondition (check this first).** Before reusing or
extending _any_ existing issue, determine whether it has an **active
claim** (its latest valid `claimed-by` comment is newer than the
configured `claim-stale-age`; distributed default 24 h) or an **open
PR**, or is otherwise actively executing. If so, you **MUST NOT edit its
body**: the working agent snapshots the issue body into its B2 plan and
treats that plan as authoritative — it never re-reads the body, so a
post-claim body edit is silently lost and becomes an implementation gap.
You **may** add a separate **comment** (never an edit or append to the
body), but **must not** rely on the claimed agent acting on it. Cover
the intended change with a **follow-up issue** (or a roadmap track around
it), and you **SHOULD** post a cross-reference comment on the claimed
issue linking the follow-up. Stale or reclaimable claims (latest
`claimed-by` older than `claim-stale-age`) are exempt — the next claimer
re-reads the latest body, so editing them is safe.

Then apply these checks in order:

1. If an existing open issue already matches the task and only lacks the
   new schema details, extend that issue instead of cloning it.
2. If an existing open roadmap already owns the initiative, add or
   refine task-list entries there instead of creating a competing
   umbrella.
3. If an existing issue is close but too broad, split follow-up work
   out of it rather than widening the original issue further. When the
   issue being split is itself a roadmap child, update the parent
   roadmap's `## Tracks` list in the same authoring action — add the
   new issue's link and adjust any sequencing notes (a short dated note
   is the observed good pattern) — subject to the claim-state
   precondition above applied to the roadmap issue's own claim/PR
   state, and record the provenance in the new issue's body (e.g.,
   `Split out of #<n>`).
4. If an existing issue has an **active claim**, an open PR, or is
   otherwise being actively executed, do **not** edit its body or
   repurpose it (see the claim-state precondition, which exempts
   stale/reclaimable claims); create a follow-up issue or extend the
   roadmap around it instead.
5. Create a brand-new issue only when no existing issue can absorb the
   work without harming ownership, clarity, or reviewability.

Report when the bundle reuses, extends, or declines to reuse an issue
so a later session can follow the reasoning.

**Open draft carriers.** A duplicate search also lists the open draft
carriers (the authoring-only label and the carrier marker;
`discover-orphan-filter --draft-carriers` prints them) and reads their
drafts and comments, because a draft kept there is invisible to an ordinary
search. A match on a ready carrier is re-authored from that carrier (see
[Draft carrier](#draft-carrier)). A match on a carrier that is not ready
(`waiting` or `held`) gets a comment on the carrier that records the new
requirement; nothing is published from it.

**Recent-window scan for just-discovered problems.** The checks above
assume the work already has a candidate home to reuse or extend. When
instead authoring an ad hoc issue for a problem **just discovered**
during the current session — a build-breaking regression noticed
mid-session, for example, rather than a task drafted from an existing
backlog — run a recent-window duplicate scan immediately before
publishing: list the newest issues regardless of state and check
whether a concurrent session already authored the same problem.

```sh
gh issue list --repo <owner>/<repo> --state all --limit 20
# or, scoped to a recency window:
gh issue list --repo <owner>/<repo> --state all --search "created:>=<YYYY-MM-DD>"
```

A hit routes back into the checks above: extend the discovered issue
instead of publishing a duplicate. When the race slips past this scan
anyway (near-simultaneous discovery), the outcome is **anticipated and
self-resolving, not a coordination failure**: both sessions proceed
independently through their own claim and implementation cycle;
whichever PR merges first wins; the other session manually verifies
the fix already landed on the default branch, then closes its own
issue and (unmerged) PR as superseded, citing the verifying evidence.
This is the same manual verify-then-close judgment call the execution
loop's B2.0 supersession re-check (`idd-work.instructions.md`) applies
after claim — this scan only adds an earlier, pre-publish checkpoint.
A fast enough race can still surface even after B2.0; when it does, it
resolves the same way.

**Previously declined check.** Before treating a proposal as new, you
**MUST** check whether it was already declined. Vocabulary alone can
miss a match: the Groom outcome recorded on issue #2996 on 2026-09-15
closed it as not-planned, yet issue #3164's own later search missed it
six days after. Search closed issues using the proposal's core nouns
rather than its new framing, plus at least one alternative phrasing:

```sh
gh api -X GET search/issues --paginate \
  -f q='repo:<owner>/<repo> is:issue is:closed reason:"not planned" <core-nouns>' \
  -f per_page=100 \
  --jq '(.items[] | "#\(.number) \(.title)"), "-- total=\(.total_count) incomplete=\(.incomplete_results) page=\(.items | length)"'
```

A fixed `--limit` cannot prove that nothing was missed: it silently stops
at the limit, and the search API caps every query at 1,000 results. Read
the output by these outcomes before judging the proposal:

- **Complete:** every summary line says `incomplete=false`, the `page=`
  values add up to `total=`, and no `#number` line appears twice (a page
  shift can repeat one issue and drop another while the sum still
  matches). GitHub does not promise a snapshot across pages, so this is a best-
  effort read: an item added and another removed during the traversal can keep
  the totals equal, and a repeated run that gives the same result confirms it.
  Judge the proposal against the listed titles.
- **Search not finished:** `incomplete=true` on any line means the
  provider timed out and the list is partial. Retry once, then narrow the
  query.
- **Over the 1,000-result ceiling:** every `gh` call exited 0 with
  nothing on stderr, the `total=` values agree, and the `page=` values add
  up to fewer than `total=`. Narrow the query with a `closed:` date range
  and run it again. Do not add nouns to narrow it, because nouns can hide
  the declined match.
- **Not a completed check:** a non-zero exit or any stderr from `gh` (for
  example a rate limit or a server error part-way through the pages),
  `total=` values that differ between lines (the search moved under the
  reader), or a `#number` line that appears twice. Run it again.

An incomplete search is not a completed previously-declined check. Do not
publish the proposal as `ready` until a narrower query completes, or
route it to `needs-decision` and record the incompleteness.

Observed 2026-10-08: reproduced read-only on `cli/cli` with the noun `pr`, where
`--limit 100` returned 100 of 288 matches with exit 0 and empty stderr. That is
a reproduction, not an incident recorded in this repository, so the failure mode
is preventive for adopters.

When the proposal changes an existing mechanism, identify the PR that
introduced or last reshaped it (for example from `git log -S` on the
mechanism's symbol, followed by its merge commit's `Merge pull
request #N` subject) and read that PR's review threads for a
**Rejected** disposition of the same idea — for example, PR #2895
review comment `3983246464` was dispositioned Rejected on 2026-09-10
as a deliberate trade-off; that rejection is recorded only in that
review thread. **Cite every match** found by either search in the
drafted issue's Background, stating what is new since that outcome.
When nothing is new, do **not** publish the issue as `ready` — route
it to `needs-decision` or drop the proposal and record why.

**Same-shape follow-up chains.** A different case from the checks
above: an issue whose own acceptance criteria explicitly ask for a
follow-up issue with the same acceptance criteria when the round does
not fully complete (a "retry again" pattern, e.g., an iterative
measurement or convergence task). Before drafting such a
same-shape successor, state what measurable forward progress the
just-completed round achieved — a changed metric, a narrowed diagnosis,
a newly-tested hypothesis, a newly-discovered and now-fixed blocker.
When the round produced no such signal (the same result, the same
diagnosis, no new information beyond the predecessor), route to
`needs-decision` (or an equivalent hold) instead of authoring another
identical-shape issue, and record why the chain paused so a later
session or human can see the reasoning. This is a sibling check, not a
replacement: the checks above guard against an accidental duplicate or
a previously declined proposal; this guards against a
correct-but-repeated pattern continuing past the point it stops being
useful.

## Output chooser

Choose the smallest safe output shape:

- **Orphan issue**: one autonomous task can finish the work, no
  roadmap-level coordination is needed, and the target repository
  discovers orphans — i.e. `issue-scope` is `roadmap-first` (the
  default; orphans are picked up as the fallback when no roadmap work is
  startable) or `orphan-first` (orphans first). If the repository uses
  `orphan-first-policy: maintainer-approved`, surface the required
  post-publication maintainer approval step. If the repository sets
  `issue-scope: roadmap` (roadmap-only) or disables public orphan-first
  discovery with `orphan-first-policy: public-disabled`, surface that
  constraint and prefer a roadmap package instead.
- **Roadmap plus sub-issues**: the request needs visible sequencing,
  parallel tracks, multiple ready issues, or multi-session handoff.
- **Stable non-ready buckets**: some work is deferred, blocked by a
  human, waiting on a decision, or outside the repository scope.
- **Draft carrier**: a draft that cannot be published under the hold now,
  because its final shape cannot be created yet, its final form waits on
  something else, or its review did not complete. A preview request also
  uses it (see [Draft carrier](#draft-carrier)).

When the repository keeps the broader issue-author approval gate,
surface the same post-publication approval step for orphan issues,
roadmaps, and sub-issues whenever the issue author is not
self-authorizing under the repository's
`maintainer-approval-actors` policy. The configured ready label from
`approvalSignals.readyLabelName` (default: `idd:ready`) is accepted
according to `approvalSignals.labelFreshnessMode` (`presence-only` by
default, optional `event-freshness`), while standalone `IDD ready`
comments from a maintainer approval actor must stay fresh against the
latest issue content and generated-plan update (or an equivalent
draft-stability signal). Until that approval condition is satisfied,
route the draft to the
approval-needed fallback bucket instead of the normal ready-to-start
set.

## Human-dependency isolation

Treat unresolved human dependency as a side effect that should be
isolated away from ready execution issues whenever possible.

- **Front-load** human-dependent work when coding cannot start safely
  until a person provides a decision, credential, permission,
  maintainer-only action, external setup, or policy choice, or until an
  unavailable system becomes usable again.
- **Back-load** human-dependent work when the remaining dependency is
  subjective review, publication choice, optional polish, or another
  post-implementation judgment that should not block an otherwise
  autonomous core change.
- Keep the central execution issue as close as possible to a pure
  autonomous unit: clear repository-local scope, no hidden human handoff
  in the implementation steps or acceptance criteria, and objective
  verification.
- Preserve unavoidable human-dependent work in an explicit stable
  bucket, dependency edge, or approval-needed hold rather than mixing it
  into a ready issue.
- Route unresolved choices to `needs-decision`, route waiting on people,
  credentials, maintainer-only actions, or unavailable systems to
  `blocked-by-human`, use `deferred` when timing or decomposition is not
  strong enough yet, and keep approval-gated ready work in the
  approval-needed hold instead of the normal ready-to-start set.
- **Interactive choice.** This rule holds whenever the auto-decide branch
  below does not apply. In an interactive session, meaning the operator
  asked for issue authoring in the current conversation, a product,
  policy, or design choice the operator can answer, and a candidate missing
  either a concrete surface or an objective verification, are asked about
  before they are published as `needs-decision`. The session asks in one
  turn, covering every such choice in the current set, each with a
  recommended option. That turn is one clarification round under
  `issueAuthoring.maxClarificationRounds`. A choice not yet asked is asked,
  not treated as silence, while the session is below the cap. A reply that
  names a concrete surface and an objective verification, and does not park
  the choice, is drafted into the ready scope. A reply that explicitly parks
  the choice, or explicitly leaves it open, publishes `needs-decision` at any
  cap, whether or not it names a surface or a verification. Any other reply
  that leaves a surface or a verification unnamed is published neither as
  `ready` nor as `needs-decision`. Below the cap, the session asks for that
  missing item in the same turn, unless it was already asked in that turn; a
  later round below the cap asks again. At or above the cap, the session does
  not ask again. With no reply after the question was sent, nothing is
  published for that choice, at, below, or above the cap. A later interactive
  session starts a new count. A session that is not interactive keeps the
  `needs-decision` route for these two cases, unless the auto-decide branch
  applies. The other routes stay as they are:
  an incomplete previously-declined search, a same-shape follow-up with
  no new signal, unclear intent, a malformed body, possible incoherence, an
  uncertain check outside these two cases, a `review-needs-decision`
  follow-up, an unattended A1.5 gap filing, and a `credential`, another
  person, or an unavailable system, which waits as `blocked-by-human`. An
  unchanged route wins when a candidate also matches one of the two cases:
  unclear intent, for example, stays on `needs-decision` even when the
  candidate also lacks a surface or a verification.
- **Auto-decide branch.** The Interactive choice rule above asks the
  operator, and a session that is not interactive publishes `needs-decision`.
  When the operator has not asked for a hearing, this branch replaces both for
  the same two cases. It applies the procedure "Auto-decide at a stop" in
  `docs/idd-workflow.md` to issue authoring, and it loosens only those two
  cases.
  - **When it applies.** The procedure's Who conditions hold, which include a
    trusted `idd-effective-config --trusted-auto-decide` read that reports the
    `authoringChoice` class `enabled`, and the operator has not asked for a
    hearing. Asking for a hearing means that an operator message in this
    conversation asks to be consulted before publication. A plain request to
    author issues is not such a request. One request covers the current
    authoring set. In every other case today's rule holds: ask when
    interactive, else publish `needs-decision`. That covers a class that is
    not `enabled`, a trusted read that fails, a hearing that was asked for, a
    cap that is reached or cannot be read, and an outcome in which the
    procedure keeps today's behavior.
  - **Options.** Draft at least two options. One of them is
    `Keep today's behavior`, which the confirmation-issue linter requires by
    name. Every other option cites repository evidence for its surface and for
    its verification: an existing path, symbol, or command. An option backed by
    cited evidence is not an invented option in the sense of the procedure.
    When no option can cite such evidence, the branch does not apply, and
    today's rule holds.
  - **Taking the option.** The session takes the recommended option only when
    it passes the procedure, the per-set cap included: the cap is counted from
    the records of the target's authoring set, as the procedure's Caps step
    says. It drafts that option into the ready scope. The body gains an
    `## Auto-decided choice` section with one entry per auto-decided choice.
    Each entry names the option, the alternatives, and the choice's `decision`
    ID, and the section states that no hearing was asked for. The heading
    differs from the provisional-decision wording that a needs-decision source
    uses, because this target closes normally. The completed-draft review
    packet lists each such choice under `constraints` as an agent choice with
    its evidence, so a reviewer does not treat it as an operator decision
    (preventive; no observed incident yet).
  - **Publication order.** The session publishes the target under the
    authoring hold first. It then files the confirmation issue with
    `class=authoringChoice`, `source` set to the target, and `set` set to the
    target's authoring set (see "Auto-decide confirmation issue" in the
    contract). Whether that is a new issue or an appended record follows the
    procedure's Record, then act step. A record counts only with the same
    source as the confirmation issue's body record, so a later target of the
    same set cannot append to an issue that another target opened: its record
    does not count, so that decision is not recorded, and the not-recorded
    branch below applies. The session then posts the link marker on the
    target.
  - **A confirmation that is not recorded.** The procedure's Record, then act
    step says when that happens. A `held` outcome counts as recorded for this
    class and is never voided.
    - When the outcome left something behind (a `recovery-hold` issue with an
      issue number, or an append that the check cannot confirm), the session
      first posts the void marker for that decision on that confirmation
      issue, as the procedure requires. It then comments the failure on the
      target.
    - Within the `## Auto-decided choice` section, every rewrite touches only
      the failed choice's entry; the rewrites below also change the scope text
      that depends on that choice. The `## Auto-decided choice` heading is
      removed only when no recorded choice is left. A `## Decision` or
      `## Decision needed` section may sit next to the remaining entries.
    - In an interactive session below `issueAuthoring.maxClarificationRounds`,
      the session asks the operator about the choice, and the ask counts as
      one clarification round. A reply that confirms the choice, or picks
      another option with a surface and a verification, replaces that entry
      with a `## Decision` record of the operator's answer. In the second
      case it also rewrites the target's scope to that option. A reply that
      parks the choice or leaves it open leads to the needs-decision rewrite
      below. Every other reply follows the Interactive choice rule as applied
      to the held target. With no reply, the target stays held and the
      session reports it.
    - Unattended, or at or above the clarification cap, the session rewrites
      the held target to the `needs-decision` route. The failed choice's entry
      becomes a `## Decision needed` section that lists the open choice and
      its options, today's route included. The chosen option is removed from
      the proposed change and the acceptance criteria, and the body gains the
      `authoring-bucket: needs-decision` marker.
    - Every rewrite, on either route, runs in this order: prepare the body;
      run the completed-draft review, because the rewrite can change the scope
      or the readiness bucket; run the lint (for the needs-decision route,
      with `--expect-bucket needs-decision` and both labels); when the route
      needs the needs-decision label, run the conflict check and the renew
      step for this set's anchor and target, add the label, and verify it;
      then run the conflict check and the renew step again, immediately before
      the body edit, as the contract's "Conflict check before every edit" and
      "Renew before every edit" rules in Authoring hold and release require;
      then edit the body. A held body with an extra label fails safe, and a
      body with the marker but without the label would not (preventive; no
      observed incident yet).
    - If the review is unavailable, the label add cannot be verified, or
      another step fails, the session makes no further edit, reports the
      recovery, and stops. The target stays held in every case.
  - **Resume and release.** A resumed authoring session that finds a held
    target whose `## Auto-decided choice` section lists a `decision` ID
    without a counting record takes the not-recorded branch above for that
    choice. The procedure keys an authoring decision by its authoring set, so
    the session reads the records of the target's set with
    `idd-auto-decision-records --records --class authoringChoice --set <set ID>
    --state all`, passing the trusted `--owner`, `--repo`, and `--base-ref` of
    the procedure's Caps step, and matches each listed `decision` ID to a
    returned record whose `source` is the target. When that read is
    unreadable (exit 1), the session makes no rewrite,
    reports it, and leaves the target held. The contract's Stage 2 release
    checklist, in Authoring hold and release, carries the same check: every
    `decision` ID listed under `## Auto-decided choice` has a counting record,
    in any state, and the item fails while that read is unreadable.
  - **Unchanged routes.** The routes that the Interactive choice rule lists at
    its end stay as they are, and each wins over this branch when a candidate
    also matches one of the two cases.
  - **Release.** Releasing the target stays a person's action. When the
    standing release approval (`standingApprovals.release`) acts, that
    class's own rules apply. That approval could then release and run the
    target before anyone reads the confirmation issue (preventive; no observed
    incident yet).
- If a task cannot be expressed without unresolved human coordination in
  the middle of implementation, it is not yet `ready`.

This principle complements the execution axes rather than replacing
them: it is a practical way to protect autonomous completion and clear
verification during issue drafting.

## Hidden human-dependency validation

Before publishing a `ready` issue, run a short pre-publication check for
hidden human dependency. Treat this as a routing aid, not a rigid
wording linter: the question is whether the work still depends on
unresolved human action, not whether the draft used one forbidden
phrase.

Ask these checks:

1. Does implementation require credentials, external access, hardware,
   or infrastructure that the executing agent cannot already reach? If
   yes, route the work to `blocked-by-human` unless that dependency can
   be front-loaded into a separate prerequisite issue.
2. Does any implementation step or acceptance criterion depend on a
   product, policy, or design decision that has not been made? If yes,
   route the work to `needs-decision`, unless the interactive choice rule
   in Human-dependency isolation applies, in which case ask the operator
   first, or the auto-decide branch there applies, in which case that
   branch takes the recommended option.
3. Do the acceptance criteria require subjective human approval instead
   of objective verification? If yes, rewrite the ready issue around
   measurable checks and back-load the optional review or publication
   judgment.
4. Does a roadmap narrative hide human-dependent work inside prose while
   the visible task list presents the item as execution-ready? If yes,
   preserve that work in an explicit stable bucket, approval-needed
   hold, or blocking issue instead of burying it in the narrative.
5. Is any dependency marker being used only to group related work or
   express preference order? If yes, remove the fake blocker and use
   task-list structure or sequencing notes instead. Keep dependency
   edges only for true start blockers.

Normal post-implementation code review, merge approval, or publication
choice does not by itself make an otherwise autonomous issue non-ready.
The ready issue should still carry its own objective verification even
when a human will look at the result afterward.

## Codebase-fidelity validation

Before publishing a `ready` issue, run a short pre-publication check that
the spec stays faithful to the existing codebase. Treat this as a routing
aid, not a rigid wording linter: A4.5 suitability triage is structural and
does not read the codebase, so a spec that contradicts established
semantics can still pass that gate and only surface the mismatch in
advisory review, costing extra review-fix round-trips.

Ask these checks:

1. When an issue reuses an existing identifier or field name, confirm the
   specified value matches that name's established semantics in the
   codebase — do not overload a name with a new shape or source.
   **Remedy**: mint a new, distinctly named field instead of overloading
   the existing one. Worked example: a candidate issue's acceptance
   criterion reads "set `retryAttempts` to the elapsed wait time in
   milliseconds" — `retryAttempts` already means a whole-pass apply
   attempt _count_ in `audit-pr-cleanup.mts`'s `CleanupAuditReport`, so
   reusing it for a duration overloads an established name with an
   incompatible shape. Fix: mint a new field instead, e.g.
   `retryWaitMs`, and leave `retryAttempts` untouched.
2. Flag values that are mutable at runtime — specify a live read at the
   point of use rather than a one-time capture at construction.
3. When an issue proposes to **delete, replace, or "align to upstream"**
   code, first check the target for an intentional-divergence signal — a
   local change made on purpose to differ from upstream. If one is present,
   require the issue body to acknowledge that divergence and justify
   overriding it, rather than silently reverting hardening a consumer added
   deliberately (blind "resync to upstream" resets are a recurring
   Discover→plan-cycle waste when the divergence turns out to be
   intentional). The recommended portable signal is a canonical inline
   code-comment convention (for example a `do-not-revert:` / `idd-divergence:`
   marker) — it travels with vendored files and needs no repo-wide label
   taxonomy. An owner/CODEOWNERS marker or a referenced tracking issue may
   also serve, but the code-comment convention is the recommended default.
   Do not hard-code any single consumer's divergence-tracking mechanism.
4. When an issue drafts a **template resync or reimport** (pulling a
   newer `idd-template/` revision into a repository that already
   adopted IDD), consult the **upstream target ref's** copy of
   `docs/customization.md`'s "Documentation lint compatibility"
   section (added 2026-08-05, commit `6ceaa6dd`) before treating
   `.markdownlint.yml` / `.markdownlint-cli2.yaml` / `.cspell.config.yml`
   as unchanged. `docs/customization.md` is itself part of the
   imported core file set, so it resolves in an installed or adopter
   context once present — but an adopter whose prior import predates
   that commit has no such section in their own local copy yet, which
   is exactly the named gap to document in the resync issue, not a
   documentation-consultation failure. Either the target ref's
   `docs/customization.md` section or, from a source checkout of
   `idd-skill` itself, `idd-template/ONBOARDING.md`'s "Re-importing"
   section, documents the same named gap: an adopter's own rule
   customizations for these files need a by-hand merge into the new
   import rather than an assumed carry-forward, and
   `idd-onboard.mjs --import` reports a `blockedOverwrites` finding
   instead of silently keeping a same-named local file as-is, unless
   the import used `--force`, which still writes the file and reports
   it in the verdict JSON (`plan` as an `overwrite` entry,
   `filesChanged`, and `written`) but omits it from
   `blockedOverwrites` so the import is not blocked (observed
   2026-08-12/13 on an
   adopter repository, `setup.ubuntu`, kurone-kito/idd-skill#2012).
5. When drafting a resync issue's Background, run a mechanical
   placeholder diff against the **upstream `idd-skill` source
   repository's** `idd-template/` trees at the two relevant refs —
   never a tree inside the target/adopter repository itself, which
   retains no local `idd-template/` directory of its own once IDD is
   imported.
   - **Baseline ref.** Use the exact tag or commit SHA actually
     imported at the adopter's prior onboarding when it is explicitly
     recorded (for example in the original onboarding PR/commit
     message) or when the operator can confirm it directly. Do not
     infer it from the adopter's current file content: neither a diff
     against the import commit nor a reverse- or forward-substitution
     content-match against a candidate upstream tree reliably pins a
     single ref — onboarding substitutes placeholder values and
     permits legitimate post-substitution edits, an import commit's
     diff itself only records the already-transformed adopter
     snapshot, and more than one upstream commit can plausibly yield
     the same imported subset. When no explicit record or operator
     confirmation is available, report the baseline as
     unresolved/ambiguous in the resync issue itself rather than
     guessing one from content alone. Do not construct `v<iddVersion>`
     (`.github/idd/config.json`) as the baseline without this check:
     `iddVersion` is only a coarse signal and can be stale, an adopter
     still on `0.1.0` has no matching tag at all (`CHANGELOG.md`
     records that `0.1.0` predates the tag discipline), and an adopter
     who pinned a raw
     commit SHA at import time instead of a tag may have no
     `v<iddVersion>` tag matching what they actually imported either.
   - **Target ref.** The new release/ref the resync targets.
   - **Scope.** Intersect both trees with the Step 2 "File list" core
     file set as it reads **at the target ref**
     (`idd-template/ONBOARDING.md`'s generated file-list block) plus
     whichever optional profile artifacts the adopter selected, not
     the complete `idd-template/` tree — a file such as
     `idd-template/ONBOARDING.md` itself is never copied into an
     adopter, so reporting it as changed is noise. Use the target
     ref's manifest, not the baseline ref's: a file the target release
     newly added to the core or a selected profile is exactly the kind
     of change a resync issue must report, and the baseline ref's own
     manifest predates it.
   - **Token filter.** Compare each ref's own placeholder table in
     effect at that ref, not today's list applied to both — a
     placeholder added or removed between the two refs is itself
     exactly the kind of token-identity change this check exists to
     report, and reusing one ref's list for the other's tree would
     hide that change. At a ref from commit `e55ccd9c` (2026-05-12)
     onward, that table is Onboarding Reference — Placeholder Values'
     "Final placeholder meanings" table
     (`docs/onboarding/placeholders.md`). An older ref has no such
     file — the placeholders were documented directly inside
     `idd-template/ONBOARDING.md`'s own "Step 1C — Collect placeholder
     values" section instead; use that section's list as the
     allowlist for a baseline ref that old. Never match every
     `{{...}}`-shaped span unfiltered either way — an unrestricted
     match also catches ordinary GitHub Actions expressions such as
     `${{ github.token }}` in an imported workflow file.
   - **Excluded paths.** Skip `docs/onboarding/placeholders.md`,
     `docs/customization.md`, and `docs/onboarding/policy-decisions.md`
     — these deliberately keep `{{...}}` tokens literal to document
     the placeholder syntax itself, so diffing them misidentifies
     literal documentation as an outstanding substitution.

   Compare the actual token identities per changed file, not only the
   aggregate occurrence count: a same-count one-for-one placeholder
   swap changes what an adopter must substitute without changing the
   count. Name any file whose placeholder tokens changed, rather than
   asserting a file needs no placeholder substitution as an unverified
   default (observed 2026-08-12/13 on an adopter repository,
   `setup.ubuntu`, kurone-kito/idd-skill#2012).
6. When a draft proposes changes to files covered by the target repository's
   configured `bundleBudgets` or `instructionSizeBudgets` entries — including
   `.github/instructions/` files, their `idd-template/` sources, and
   onboarding documents — first
   resolve that repository's own bundle-budget policy. For a changed
   `idd-template/` source that is not itself listed in `bundleBudgets.files`,
   resolve its generated target through the target repository's `syncPairs`
   (or equivalent source-to-target mapping) before selecting bundles;
   evaluate that target path as changed. For each applicable
   `instructionSizeBudgets` entry covering a changed file, run its per-file
   limit and near-ceiling-ratchet checks on banner-stripped byte totals before
   claiming headroom. For every
   configured
   bundle containing a changed file, compare its measured,
   banner-stripped total with its `bundleBudgets.limitBytes` and apply the
   `contextCeiling.maxUtilizationPct` constraint before claiming byte-budget
   headroom. Apply the same check when a draft adds a file to a bundle or
   changes the `bundleBudgets`, `instructionSizeBudgets`, or
   `contextCeiling` policy: evaluate the
   proposed post-change bundle memberships and limits in addition to current
   manifest entries. For a proposed `bundleBudgets.limitBytes` increase,
   include the base-reference near-ceiling ratchet and full
   `contextCeiling` policy in the proposed pass/fail result. Use the linked
   Context ceiling section for threshold, absolute-limit, and exemption
   mechanics. When the draft also changes `noticeUtilizationPct`, record the
   lower of the base and proposed values for the near-ceiling-ratchet result.
   Include every other applicable
   manifest budget, including `instructionSizeBudgets` per-file limits and
   their near-ceiling ratchets, when the draft changes a governed file or
   proposes a budget-policy edit, using the target repository's own
   configured values.
   Record each affected bundle or file's measured total, configured limit,
   utilization, applicable ceiling, ratchet status (`not applicable` when no
   relevant increase is proposed), and pass/fail result in the draft's
   headroom claim. If no applicable budget entry is configured, or the target
   repository does not define these source-repository-only settings, do not
   claim headroom: state that no repository-configured byte/context ceiling
   was found or use the target's own declared budget checks when available.
   These checks preserve the observed regressions in
   [#1213](https://github.com/kurone-kito/idd-skill/issues/1213) (closed
   2026-07-03) and [#1259](https://github.com/kurone-kito/idd-skill/issues/1259)
   (closed 2026-07-04), where recovered headroom regressed without an upper
   bound. Use the
   [Context ceiling](https://github.com/kurone-kito/idd-skill/blob/main/docs/policy-constants.md#context-ceiling)
   section as the authoritative policy reference instead of copying its
   mechanics into the issue.
7. When a draft changes a documented rule, default, threshold, name, or
   behavior, find every restating site of the old statement, not only the
   code and the main paragraph the issue names. Pick two or three
   distinctive phrases of the old statement and run `git grep -n -F` once
   per phrase across the directories and agent entry files the checkout
   has (in this repository: `docs/`, `idd-template/`, `.github/`,
   `schemas/`, `skills/`, `src/`, `tests/`, `AGENTS.md`, `CLAUDE.md`,
   `GEMINI.md`, `.github/copilot-instructions.md`). `git grep` ignores a
   path the checkout lacks, so the list may be trimmed to what exists, but
   a directory left out is a restating site the search cannot find.
   `git grep` cannot tell a comment from a rule, so judge each hit. List
   every restating site that still states the old rule under
   `## Candidate files`, or give a one-line reason in the body for leaving
   it. Where a phrase is distinctive enough that its
   return would be a regression, add an acceptance criterion that it
   cannot return, such as a data-only `forbiddenPatterns` entry in
   `audit/sync-manifest.json` enforced by `audit-docs --check`. A
   restating site outside the issue's scope is filed as its own issue,
   not left in a pull request description.

### Loosening a fail-closed check

**Region classifier:** names the parser or function that decides each region
class the change depends on, and the coordinate system of the text that it
reads (for example, raw lines or fence-stripped text).

**Must-keep shapes:** lists the rejected shapes that the change must still
reject, one per line. The list is not exhaustive. A reviewer checks the
change against it and adds any shape that the change would newly accept.

This subsection cites the observed incident: issue `#3891` and PR `#3934`,
observed 2026-10-09. See `docs/idd-design-rationale.md#cite-the-observed-incident`.

## Live-observed claim citation

When a drafted issue's Background section (or its `## Goal` / `## Why
this matters` equivalent, per the schema in use) asserts a "live
observed" runtime behavior claim (as opposed to a claim verifiable by
reading static source), cite a concrete, checkable artifact for it — a
permalink, a PR/comment/run ID, or an inline reproduction snippet —
rather than only a prose description of the observed event. A drafting
session that already has the artifact in hand (a PR review thread, a
workflow run, an adopter's own report) should cite it directly instead
of paraphrasing from memory; a worked example already exists elsewhere
in this file: "(observed 2026-08-12/13 on an adopter repository,
`setup.ubuntu`, kurone-kito/idd-skill#2012)".

This is not a mechanical `audit-authored-issue` gate check: a
live-observed claim is prose-level and not reliably machine-detectable
without a high false-positive risk. Apply this discipline at drafting
time instead, before an unsupported claim ships in one of these
sections that another session or reviewer cannot independently
re-verify.

## Dependency minimization

Encode a dependency edge only when it reflects a true correctness,
availability, or ordering constraint.

- keep independent sibling tasks as roadmap task-list entries, with
  short sequencing or parallelization notes when that helps reviewers or
  later agents
- use visible or sequential dependency markers only when the issue
  cannot start safely until the dependency resolves
- do not create an artificial serial chain when sibling tasks could be
  reviewed and verified independently
- do not split one natural, cohesive change into artificial sibling
  issues only to widen parallel execution
- whenever an issue's own narrative states that its work cannot safely
  start until another named issue resolves, encode `Blocked by #NNN`
  for that issue rather than leaving the constraint as prose-only
  sequencing. Discover and A4.5 honor the hard `Blocked by` edge, not
  a narrative "runs after #NNN" note: A4.5 Actionability inspects the
  body, not completability, so a narrative-only dependency reports the
  issue startable the moment its other filters pass, and claiming it
  then means either violating the asserted constraint or doing the
  referenced issue's unresolved work first. This rule is general, not
  limited to a fixed list of cases; the two recurring patterns below
  are illustrative, not exhaustive
- **example — docs or operator-help child that documents behavior
  implemented by sibling issues**: encode `Blocked by #NNN` for those
  implementation issues (or otherwise sequence the docs child to run
  after they merge) so the documentation is written against **shipped**
  behavior. Describing designed-but-unshipped behavior in the present
  tense is a recurring advisory-review-thrash pattern; "describe shipped
  behavior" is a true ordering constraint, so this edge is consistent
  with the encode-only-a-real-constraint rule above
- **example — finalize or verify track whose acceptance criteria
  assert state produced by sibling implementation tracks**: encode
  `Blocked by #NNN` on **each** such sibling rather than stating the
  ordering only in prose. A prose-sequenced finalize track reports
  startable the moment its build foundation closes, and claiming it
  then means either failing its acceptance criteria or doing
  the siblings' unmerged work
- once a `Blocked by #NNN` / `Depends on #NNN` reference resolves —
  the referenced issue closes **with its required outcome verified as
  delivered**, not merely closed as not-planned, superseded without an
  equivalent implementation, or later reopened — revisit the blocked
  issue's own body and remove that reference and its explanatory wait
  prose, rather than leaving it in place as inert history, but keep
  any prose identifying the delivered artifact or interface this
  issue's own scope depends on. A line naming several references
  (`Blocked by #10, #11`) keeps the still-open ones — remove only the
  resolved reference, and remove the whole line only once every
  reference on it has resolved. When the
  underlying constraint is not actually met, reopen the prerequisite
  issue or repoint the dependency line at an open replacement issue
  instead of leaving a stale edge in place:
  `discover-readiness-check` blocks only on an `OPEN` referenced
  issue, regardless of why it closed, so retaining the edge alone does
  not keep the dependent issue blocked. (Observed 2026-08-13 on issue
  #1994's `Blocked by #1985` note, after #1985 closed; reported in
  #2002.) This cleanup is more than tidiness: stale wait-explaining
  prose can trip `checkVerifiability`'s subjective-approval heuristic
  in
  `suitability-triage.mts`, which matches either a single line
  combining a subjective-subject word (`maintainer`, `stakeholder`,
  `human`, `opinion`, `judgment`/`judgement`, `ux`, or `feel` — not
  only authority nouns) with a gate word (`approval`, `sign-off`/
  `signoff`, `decision`, or `preference`), or a gate word followed
  within 80 characters — including across lines — by a
  subjective-subject word.
  This still fires even though the structural dependency filter
  already correctly treats the closed reference as unblocking

Common parentage, shared files, and generic correctness claims alone do
not establish an edge. The roadmap #4079 example is described in
[Per-edge rationale examples](https://github.com/kurone-kito/idd-skill/blob/main/skills/issue-authoring/references/draft-patterns.md#per-edge-rationale-examples)
(roadmap #4079 opened 2026-10-12); the shared-file-only and
generic-claim cases are preventive; no observed incident yet.

To justify each dependency edge, name the predecessor output, the
dependent operation or acceptance criterion it blocks, and the evidence
that supports the relationship. Ask what fails without that output while
keeping the other valid prerequisites. Keep the concise rationale in
the issue body. For a multi-issue set, map each hard edge in
`relationships` and support it with `evidence`. For a single issue,
keep the rationale in the body and supporting evidence in `evidence`;
`relationships` remains empty as the packet schema requires. Do not add
packet fields. Keep contention and preferred order in scheduling notes.
Review each edge against the body and packet, then review the set for
independent siblings and natural cohesion. Do not impose a parallelism
quota or another approval gate.

## Nested roadmap nodes

Use a nested roadmap when one roadmap track needs its own coordination
boundary, active child list, or multi-session handoff. A nested roadmap
is still a roadmap node, not a normal execution candidate.

Authoring rules:

- reference the nested roadmap from the parent roadmap task list instead
  of hiding it in prose
- give the nested roadmap its own roadmap marker and `## Tracks` section
  that links the active child work it coordinates
- treat the nested roadmap as a coordination/audit node for discovery
  and roadmap audit; do not draft it as normal A3/A4/A5 execution work
- use two-level or three-level nesting only when the intermediate
  roadmap has its own active child work or handoff boundary
- do not use `Blocked by #NNN` or
  `<!-- <marker-prefix>-blocked-by: ... -->` only to group leaf issues
  under an active nested roadmap; reserve those encodings for true
  execution dependencies or sequential roadmap dependencies between
  separate roadmaps

Validation expectations:

- each nested roadmap node is linked from its parent roadmap task list
- each nested roadmap node links its own active child work from its body
- cycles, duplicate references, and closed intermediate roadmaps with
  hidden open descendants must be surfaced as validation failures or
  explicit follow-up notes, not silently normalized away

## Required dependency encoding

- Roadmap identity via `<!-- <marker-prefix>-roadmap-id: ... -->`
- Active child issues via roadmap task-list links
- Issue-to-issue dependencies via `Blocked by #NNN`, line-anchored
  (after optional indentation, blockquote `>` markers, and at most one
  list marker), with a bare `#NNN`, a qualified `owner/repo#NNN`, or a
  full GitHub issue URL as the reference. A mid-line mention, a
  near-miss spelling or shape (an emphasis-wrapped keyword,
  `Blocked-by`/`BlockedBy`/`Depends-on`, a full-width colon, or a
  Markdown-link reference) is rejected unconditionally by the
  `dependency-line-grammar` mechanical check (see
  [Mechanical pre-publish gate](#mechanical-pre-publish-gate)) — none
  of these produce a dependency Discover can actually resolve. A
  cross-repository token on an otherwise well-formed line is rejected
  only when the linter is given `--current-repo` and it does not
  match; without that context the token is treated as unverifiable,
  not malformed, since Discover's own live run resolves a same-repo
  reference correctly regardless.
- Sequential roadmap dependencies via
  `<!-- <marker-prefix>-blocked-by: ... -->` only when a separate
  roadmap
  must close first

## Required draft content

### Candidate files format

The `## Candidate files` section is not free-form prose: the
`discover-shared-file-overlap` evidence helper parses it as machine input
for the A4 Step 2 high-contention shared-file check (see
[High-contention shared-file overlap](https://github.com/kurone-kito/idd-skill/blob/main/docs/policy-constants.md#high-contention-shared-files)).
Populate it accurately rather than as a loose reading aid for humans.
Required for an orphan whose effort hint is `S` or `M`; optional for an
orphan whose effort hint is `L`, absent, or malformed, and for a roadmap
issue. Required for a ready
[child issue under a roadmap](#child-issue-under-a-roadmap) (see
[Required draft content](#required-draft-content) below). For a child,
the section parsing to zero paths -- heading missing or present but
empty -- disqualifies it from `ready`, unless it also carries an
`authoring-bucket: needs-decision`/`blocked-by-human` marker or a
suitability score of `1` (`audit-authored-issue`'s
`candidate-files-not-empty` check). For a child routed to one of those
exceptions, omit the section or leave it empty only when no repository
file is expected. This is authoring guidance: the validator checks the
route marker or score, but does not check whether a repository file is
expected. A child or an orphan with an `S` or
`M` effort hint must also stay within the
[over-scope split threshold](#effort-hint)
(`effort-candidate-file-limit`). For an orphan with an `S` or `M` hint,
a missing or zero-path section fails that check with no exemption: a
`Split out of` line, a human-bucket marker, and a suitability score of
`1` do not excuse it. The over-limit rule for orphans followed the
overruns in issues `#4372` and `#4375`; the section requirement itself is
preventive (no observed incident yet).

- List each candidate file path inside backticks, one path (or one
  bullet) per line — for example `` - `src/scripts/idd-onboard.mts` ``.
  The parser extracts every backtick-quoted path in the section,
  including continuation lines of a multi-line bullet.
- A bullet with no backticks at all still falls back to its leading
  path-like token, but backtick-quoting every path is the reliable form
  and should always be used.
- The section ends at the next Markdown heading, **of any level** —
  even a deeper subheading closes it. Anything inside it that looks
  like a path — backtick-quoted or a bare bulleted leading token — is
  parsed as a candidate file, so keep unrelated notes, caveats, or
  subheadings outside the section.
- A required edit is a bullet that begins `Required edit:` and names
  one backticked repository path. List that path under
  `## Candidate files` too: the effort limit counts only the listed
  paths, and a body that named a required edit but left it out of the
  list was observed on closed issue `#4809`.
  `audit-authored-issue` reports each such path that the section does
  not list as a warning (`required-edit-candidate-files`). The audit
  still passes, and the path is not added to the effort count. A body
  that does not use the bullet is never warned.

### Orphan issue

- title with a concise user-facing summary
- `## Background` or `## Goal`
- `## Proposed change`
- `## Acceptance criteria`
- `## Candidate files` with at least one path when the effort footer is
  `S` or `M`; optional for `L`, an absent effort footer, or a malformed
  one (see [Candidate files format](#candidate-files-format))
- an autopilot-suitability footer at the end of the body (visible
  line + `<!-- <marker-prefix>-autopilot-suitability: N -->` marker;
  see [Autopilot-suitability score](#autopilot-suitability-score))
- an optional effort footer next to it (visible line +
  `<!-- <marker-prefix>-effort: S|M|L -->` marker; see
  [Effort hint](#effort-hint)) — a soft Discover selection tie-breaker,
  fail-safe on absence

Validation expectations:

- no `<marker-prefix>-roadmap-id` marker
- no `<marker-prefix>-blocked-by` marker
- acceptance criteria are explicitly verifiable
- the issue stays discoverable under the target repository's
  `issue-scope` setting
- exactly one autopilot-suitability footer with an integer 1-5
  marker; a score of `1` carries the configured `blocked-by-human` label
  (default `status:blocked-by-human`), unless an
  `authoring-bucket: needs-decision` marker substitutes the configured
  needs-decision label instead (see
  [Authoring-bucket marker](#authoring-bucket-marker))
- passes the completed-draft adversarial review and then the
  `audit-authored-issue` mechanical pre-publish gate for the
  `orphan` shape (see
  [Completed-draft adversarial review](#completed-draft-adversarial-review)
  and [Mechanical pre-publish gate](#mechanical-pre-publish-gate))

### Roadmap issue

- title that describes the umbrella initiative
- `## Goal`
- `## Background` or `## Why this matters`
- `## Tracks`
- `## Success criteria`
- one `<!-- <marker-prefix>-roadmap-id: <roadmap-id> -->` marker
- an autopilot-suitability footer at the end of the body (visible
  line + `<!-- <marker-prefix>-autopilot-suitability: N -->` marker)
- an optional effort footer next to it (visible line +
  `<!-- <marker-prefix>-effort: S|M|L -->` marker; see
  [Effort hint](#effort-hint)) — a soft Discover selection tie-breaker,
  fail-safe on absence

Validation expectations:

- every active child issue or nested roadmap node is referenced from the
  roadmap body
- the roadmap explains why multiple issues exist
- sequencing and blocking are explicit
- each dependency edge names its consumed predecessor output, blocked
  operation or criterion, supporting evidence, and counterfactual with
  other prerequisites retained; independent siblings stay in the
  roadmap task list and the set preserves natural cohesion
- nested roadmap entries stay identifiable as coordination/audit nodes
  instead of normal execution leaves
- exactly one autopilot-suitability footer with an integer 1-5
  marker; a score of `1` carries the configured `blocked-by-human` label
  (default `status:blocked-by-human`), unless an
  `authoring-bucket: needs-decision` marker substitutes the configured
  needs-decision label instead (see
  [Authoring-bucket marker](#authoring-bucket-marker))
- passes the completed-draft adversarial review and then the
  `audit-authored-issue` mechanical pre-publish gate for the
  `roadmap` shape (see
  [Completed-draft adversarial review](#completed-draft-adversarial-review)
  and [Mechanical pre-publish gate](#mechanical-pre-publish-gate))

### Child issue under a roadmap

- title with a concrete task summary
- `## Background`
- `## Proposed change`
- `## Acceptance criteria`
- `## Candidate files` with at least one path for a ready child; a child
  routed by an `authoring-bucket: needs-decision` or
  `authoring-bucket: blocked-by-human` marker, or a suitability score
  of `1`, may omit the section or leave it empty only when no repository
  file is expected (see
  [Candidate files format](#candidate-files-format) above)
- optional dependency line or sequential roadmap marker when needed
- an autopilot-suitability footer at the end of the body (visible
  line + `<!-- <marker-prefix>-autopilot-suitability: N -->` marker)
- an optional effort footer next to it (visible line +
  `<!-- <marker-prefix>-effort: S|M|L -->` marker; see
  [Effort hint](#effort-hint)) — a soft Discover selection tie-breaker,
  fail-safe on absence

Validation expectations:

- the issue is referenced from its parent roadmap task list
- acceptance criteria are locally verifiable
- for a ready child, `## Candidate files` lists the files it is expected
  to touch so the A4 Step 2 high-contention shared-file check
  (`discover-shared-file-overlap`) can actually engage; a child routed
  with an `authoring-bucket: needs-decision`/`blocked-by-human` marker
  or suitability score of `1` may omit the section or leave it empty
  only when no repository file is expected. That condition is authoring
  guidance: the validator recognizes the route marker or score but does
  not check whether a repository file is expected
- any dependency marker is resolvable, intentionally chosen, and
  justified
- the issue can be claimed independently without absorbing sibling work
- exactly one autopilot-suitability footer with an integer 1-5
  marker; a score of `1` carries the configured `blocked-by-human` label
  (default `status:blocked-by-human`), unless an
  `authoring-bucket: needs-decision` marker substitutes the configured
  needs-decision label instead (see
  [Authoring-bucket marker](#authoring-bucket-marker))
- passes the completed-draft adversarial review and then the
  `audit-authored-issue` mechanical pre-publish gate for the
  `child` shape (see
  [Completed-draft adversarial review](#completed-draft-adversarial-review)
  and [Mechanical pre-publish gate](#mechanical-pre-publish-gate))

### Gate-rule verdict table

A drafted issue that changes a rule which decides a verdict (a gate,
classifier, threshold, or routing rule) carries a verdict table in its
acceptance criteria. An orphan or child issue puts the table under
`## Acceptance criteria`. A roadmap issue puts it under
`## Success criteria`, the section that the roadmap shape defines. The
table has one row per decision-relevant input case, with three columns:

- **Input**: the observable inputs of the case, such as a reply's
  author, its timing, its body shape, or a count.
- **Expected verdict**: the outcome the rule must return for that input.
- **Source decision**: the recorded decision or evidence that sets the
  row's verdict.

For an unbounded value such as a count, a duration, or a timestamp, a
row covers an equivalence class or a boundary (below, at, and above a
threshold), not every value. Every recorded decision that changes such a
rule maps to at least one row. A decision that names a rule without its
edge cases leaves the gap the table closes.

Observed incidents:

- Observed 2026-10-10 to 2026-10-11, issue
  `kurone-kito/idd-skill#3942` and PR `kurone-kito/idd-skill#4000`: the
  cited-item disposition rule took 13 Copilot review rounds and 14 commits
  to settle. The recorded decision did not name whether a **Rejected**
  reply counts, under what evidence, or how an empty or count-mismatched
  per-item view is judged.
- Observed 2026-10-10, issue `kurone-kito/idd-skill#3947`: the published
  issue holds a recorded decision whose premise its own reproduction
  contradicts, and the marker the decision names is absent from the source.

### Destructive operations

A drafted change that deletes a file, overwrites an existing file,
removes a tree recursively, records ownership of a file, or writes to a
path that could be a link gives each such operation an acceptance
criterion for each of the six cases below, or names the guard that makes
the case impossible. The completed-draft critique checklist asks the
reviewer to check this; `audit-authored-issue` does not.

1. **Ownership.** A file that the tool did not create is never recorded
   as the tool's own, even when its content matches what the tool would
   write. Pre-existing content that the tool did not create is left alone.
2. **User edits.** A file that the user edited, or added beside the
   managed files, survives the operation. The operation refuses, instead
   of removing it, and a refusal removes nothing.
3. **Overwrite.** The operation does not replace an existing file that it
   does not own. An overwrite the operator wants is named in the body's
   open questions for operator approval.
4. **Links.** Each existing component of the target path below the root is checked
   with a no-follow stat before the first write or removal. A path component that
   does not exist yet is created only after every existing component above it
   has been checked. The write itself uses a no-follow open for the final
   component, so a write to a final-component link is refused, and a removal
   of a final-component link removes the link without following it. A write to
   a file with more than one hard link is refused, because a no-follow stat
   cannot show that another name for the same file lies outside the root;
   removing one of its names leaves the others in place. If the
   platform cannot close the window that remains between a check and the act,
   the body states that window as an open risk for the operator to accept.
5. **Recursive removal.** A recursive removal finds every path it would remove
   with no-follow stats before it removes anything, and it does not descend
   through a symlink. It removes the link itself, and it refuses, removing
   nothing, when any path it would remove lies outside the root.
6. **Root containment.** Nothing outside the root is written or removed. The
   root is the directory the operation is given to work under, such as the
   data directory an install writes into. This holds even through a link that
   the tool created itself. A write or removal whose path has a symlinked
   parent component below the root is refused, not followed: each such
   component is found with a no-follow stat before the write or removal runs,
   and a refusal removes nothing. A removal of a final-component link removes
   the link itself, as item 4 says. This covers a non-recursive removal as
   well as a recursive one.

In cases 4 to 6, anything that a no-follow check cannot settle is an open risk
that the body names for the operator to accept. Examples are the resolution of
the root itself when the root is a link, a link above the root, and the window
between a check and the act, which item 4 describes. The refusals in items 4
to 6 take precedence, so the open risk applies only where no item refuses the
case.

**Reference inventory.** This requirement applies on its own, whether or not
one of the six cases applies, and it replaces none of them. A drafted change
that deletes, renames, or moves a repository path or tree includes, before
publication, an inventory of the repository references to that path and of its
executable consumers. The inventory covers prose documentation that names the
path, and links, tests, hooks, workflows, templates, and scripts that read,
open, or point at it. Like the restating-site search in
[Codebase-fidelity validation](#codebase-fidelity-validation), it adds each
reference or consumer that must change to Candidate files, and the body names
each one that stays valid with the reason it remains valid; that statement is
body prose, not an acceptance criterion. The completed-draft critique checklist
asks the reviewer to check this; `audit-authored-issue` does not.

Observed incidents:

- Observed 2026-10-12 to 2026-10-13, PR `kurone-kito/idd-skill#4073`, closed
  without merging, for issue `kurone-kito/idd-skill#3825`: the issue's
  acceptance criteria said nothing about these cases, and review then found
  an uninstall that deleted a file the user had added or edited inside the
  payload (case 2, review thread), a byte-identical file that predated the
  install and was recorded as installer-owned (case 1, comment 4249375122),
  and managed data paths that followed a symlink component, so writes
  resolved outside the data root (cases 4 and 6, comment 4249375009). Cases
  3 and 5 have no observed incident yet; they are preventive.
- For the reference inventory, observed in issue `kurone-kito/dotfiles#680`,
  closed 2026-10-28 on the merge of PR `kurone-kito/dotfiles#691`: its
  Candidate files listed two instruction and skill directories, two docs, and
  two helper tests. At the parent commit
  `8681c44c7dfc4c0e1bbdc55f5ba74c58c8512f8f`, at least six references to the
  removed paths sat outside that list, among them two tests that open an
  instruction file, a doc that names one in prose, a docs index that links the
  instruction set, an issue template that links the skill, and a hook that
  points at an instruction file.

## Drafted issue prose language

A drafted issue's human-readable prose sections — `## Background` (or
`## Goal`/`## Why this matters`), `## Proposed change`,
`## Acceptance criteria`, and the roadmap shape's `## Tracks` /
`## Success criteria` — follow the target repository's resolved
`authoringLanguage` value from `.github/idd/config.json`:

- A fixed BCP-47-shaped tag (for example `en`, `ja`, `fr`) makes the
  drafted prose use that language.
- The literal `match-source` matches the operator's live conversational
  language during an interactive/hearing issue-authoring session.
- An absent field defaults to English.

See `docs/customization.md`'s Authoring Language section for the full
field definition.

**Marker/footer carve-out**: this never changes any HTML-comment
marker's machine-parsed format, nor any visible-line mirror whose exact
wording a mechanical regex parses. Concretely, the autopilot-suitability
and effort footers' visible lines (`_Autopilot suitability: N / 5 ...`
/ `_Effort: S | M | L ...`) must stay in their exact canonical English
wording regardless of `authoringLanguage`, since `audit-authored-issue`
matches them against a fixed English-phrase regex.

## A4.5 Suitability Gate Alignment

When an issue is published and reaches the IDD discover phase, the A4.5
pre-claim gate will evaluate it against seven suitability checks. The
authoring skill should catch these issues before publishing:

| Check                    | Authoring Bucket     | How to Prevent                                                                  |
| ------------------------ | -------------------- | ------------------------------------------------------------------------------- |
| Repository Fit (Check 1) | `out-of-scope`       | Ensure issue is scoped to this repository; escalate if it crosses boundaries    |
| Coherence (Check 2)      | `ready` or escalated | Validate issue body against schema before publish                               |
| Safety/trust (Check 3)   | `ready` or escalated | Screen issue body for code injection and untrusted markers                      |
| Duplicates (Check 4)     | `ready` or escalated | Run reuse-first checks before creating a new issue                              |
| Actionability (Check 5)  | `ready` or escalated | Ensure the issue describes concrete work; escalate if blocked by human decision |
| Autonomy (Check 6)       | `ready` or escalated | Ensure agent can complete without external coordination                         |
| Verifiability (Check 7)  | `ready` or escalated | Ensure success is verifiable; escalate if it requires subjective approval       |

**Check 3 descriptive-text rule**: a descriptive sentence can match the
policy-override detector even when it only explains existing behavior, for
example a sentence that uses the word "override" next to "the gate". Observed
2026-10-11 on issue `#3947`: one such sentence failed the trust check and
stopped Discover. The whole sentence must sit inside one code span or one fenced
block, which the body's code-region mask skips. A single word inside a span is
not enough. The detector stays fail-closed. For `orphan` and `child` drafts,
`audit-authored-issue` runs the same check before publication, so a sentence
that is not reworded fails there rather than at Discover time.

**Check 7 escape-hatch pattern**: an either/or acceptance-criteria bullet
where one branch is a substantive change and the other reads as "or
document the gap/tradeoff" is not an automatic Check 7 PASS -- the
documentation branch must itself name a concrete, checkable requirement,
or evaluate it on its own merits and route to `needs-decision`. See
`idd-suitability.instructions.md`'s Edge Cases section ("Escape-hatch
acceptance criteria") for the full worked example.

Pre-publish validation checklist:

1. **Coherence**: Issue body is well-formed, title+description are
   clear, intent is parseable
2. **Safety**: No code injection, marker injection, or untrusted input
   in issue body
3. **Uniqueness**: Reuse-first check passed; no duplicate or superseded
   work
4. **Human dependency isolation**: Ready issues do not hide unresolved
   decisions, credentials, subjective approvals, or mid-implementation
   human handoffs
5. **Factual-claims check**: before the completed-draft adversarial
   review and mechanical audit, verify material factual claims under the
   [Factual-claims check](#factual-claims-check). Put support in the
   review packet's existing `evidence` array and route materially
   unresolved claims under the existing rules
6. **Completed-draft review**: the drafted body has passed the
   [completed-draft adversarial review](#completed-draft-adversarial-review)
   before the linter runs
7. **Mechanical audit**: the drafted body passes the
   `audit-authored-issue` linter for its declared shape (see
   [Mechanical pre-publish gate](#mechanical-pre-publish-gate)) — for the
   `orphan` and `child` shapes, this now also runs the same A4 criteria
   and the six offline-evaluable A4.5 checks this table lists, catching
   most of a would-be A4/A4.5 failure here instead of only at Discover
   time

If any check is uncertain, route the issue to `needs-decision` or
`blocked-by-human` during drafting instead of publishing a
marginally-ready issue. An uncertain check that is one of the two
interactive cases in Human-dependency isolation follows that section's
auto-decide branch when it applies, and that section's interactive rule
otherwise. Every other uncertain check still uses this sentence, and this
sentence does not turn those other checks into an ask.

## Factual-claims check

Before the completed-draft adversarial review and mechanical audit,
verify material factual claims that justify a draft's scope or design
against current sources.
This includes repository behavior against current code and documentation,
issue or pull-request status and prior decisions against live GitHub
records, and runtime observations under
[Live-observed claim citation](#live-observed-claim-citation).

Correct, qualify, or remove any such claim the evidence does not support. Put
supporting file references, GitHub permalinks, or read-only command
evidence in the review packet's existing `evidence` array. If a claim
remains unverified and materially affects the proposed scope or rationale,
route it under [Human-dependency isolation](#human-dependency-isolation)
and [A4.5 Suitability Gate Alignment](#a45-suitability-gate-alignment): use
`needs-decision` for an unresolved product, policy, or design choice, and
`blocked-by-human` when verification waits on a person, credential, asset,
or outside system.
This check adds no field to the review packet schema and does not change
the completed-draft review itself. This responds to the factual-history
error reported in [issue #4566](https://github.com/kurone-kito/idd-skill/issues/4566)
for a draft carried in [issue #4479](https://github.com/kurone-kito/idd-skill/issues/4479),
concerning [issue #3838](https://github.com/kurone-kito/idd-skill/issues/3838)
and [issue #1019](https://github.com/kurone-kito/idd-skill/issues/1019).
The checklist placement is tracked in
[issue #4643](https://github.com/kurone-kito/idd-skill/issues/4643).

## Completed-draft adversarial review

This review is distinct from the Intake and Clarification critique.
That earlier pass reviews the emerging interpretation, before a body
exists. This pass reviews each completed roadmap, child, or orphan
draft after drafting and before `audit-authored-issue` and before
publication.

Review and audit a roadmap shell while its `## Tracks` list may still
be empty, then publish and acquire that shell. Review and audit each
child before that child's publication. Writing the real child numbers
into `## Tracks` revises the roadmap: review that revised body (that
review covers only `## Tracks` and is not counted by the **Round cap.**
rule), then run the linter again, before saving the edit. Do not hold
child publication until the parent task list is final.

The reviewer receives the exact candidate title and body, plus only
this packet:

- the user's goal
- confirmed constraints and design choices
- relevant evidence or file references
- relationship context for a multi-issue set
- the issue-authoring critique checklist below

Tell the reviewer to report only problems it can show with evidence (see
the finding-evidence rule below), and that an empty findings list is a
correct result, not a failed review.
For a configured delegate, the caller adds the instruction to `constraints` as
one string that names the four evidence forms in full: a quoted line with its
`path:line` in the current tree, a command with its output, a live GitHub
record, or a concrete case that contradicts an acceptance criterion.

For a multi-issue set, map each hard edge in `relationships` to its
producer output and blocked work, and use `evidence` to support that
relationship. For a single issue, keep `relationships` empty and put
supporting evidence in `evidence`. Keep the packet aligned with the
concise rationale in the issue body; the packet schema stays unchanged.

The packet does not include the whole conversation or unbounded work
instructions.

**Issue-authoring critique checklist.**

- the title and body match the confirmed goal and constraints
- a concrete surface and an objective verification are named
- acceptance criteria are checkable without a hidden human decision,
  credential, or subjective approval
- each dependency edge names the consumed predecessor output, blocked
  operation or criterion, supporting evidence, and counterfactual with
  other prerequisites retained. The body and packet agree; for a
  multi-issue set, `relationships` maps each hard edge and `evidence`
  supports it, while a single-issue packet keeps `relationships` empty
  and uses `evidence` for support. Independent siblings stay in the
  roadmap task list
- the set preserves natural cohesion without a parallelism quota or a
  new approval gate
- the draft stays inside the specificity target range: no hidden
  assumption that only a top-tier model could infer, and no
  step-by-step runbook, so a middle-tier cloud model can implement it
  without drifting
- candidate files, when present, are cues rather than an edit script
- a `review-needs-decision` body follows the body contract below,
  including its headings, source-comment link, and quoting rules
- a change that loosens a fail-closed check names its region classifier and
  its must-keep shapes under `Loosening a fail-closed check`, and the reviewer
  checks both before the draft is published
- a draft that orders state-changing steps (claims, locks, POSTs, branch or
  worktree mutations, releases) states, for each step that can fail after an
  earlier step has changed state, the observable outcome and the next action; a
  draft that cannot state that outcome is revised before the mechanical gate,
  and if it still cannot after revision, it goes to needs-decision.
- a finding whose claim is identical to a `previously rejected:` string's
  claim (wording may differ), in the same `draftSection`, is reported as a
  repeat candidate that quotes that string, not as a new finding; the reviewer
  does not decide that the rejection still holds, and the author applies the repeat
  test (see
  [Carry-forward of rejected findings](#carry-forward-of-rejected-findings))
- when the packet's `constraints` array carries a `verification scope:` string,
  the review covers only the sections and changes that string names, except
  that new evidence may reopen a dispositioned finding, and for each
  `answered finding:` string it checks that the revision fixes that finding
- a draft that deletes, overwrites, recursively removes, records ownership of
  a file, or writes to a path that could be a link gives each such operation
  an acceptance criterion for each of the six cases under
  [Destructive operations](#destructive-operations), or names the guard that
  makes the case impossible; the reviewer flags a destructive operation whose
  criteria leave a case unanswered
- a draft that deletes, renames, or moves a repository path or tree includes
  the reference inventory under [Destructive operations](#destructive-operations):
  repository references, including prose documentation that names the path, and
  executable consumers (links, tests, hooks, workflows, templates, and scripts);
  the reviewer flags a draft with no inventory, or one where a reference or
  consumer is neither in Candidate files nor explained as still valid

**Round cap.** A draft gets one completed-draft review round. After a
substantive revision, the Disposition rule calls for a verification review
that covers only the changed sections and the findings that the revision
answered; a draft gets at most two such verification reviews. A verification
review may reopen a dispositioned finding when new evidence shows that the
disposition no longer holds, or when the revision does not fix a finding
marked `fixed`. A repeat of a rejected finding that passes the carry-forward
repeat test is not reopened without new evidence. After both verification
reviews are used, stop and ask the operator before publishing if a finding
that breaks an acceptance criterion or a safety invariant remains, or if a
revision other than writing child numbers into `## Tracks` changes more than
wording; the operator's answer decides whether one more scoped verification
review runs.
Every other finding left after the cap becomes a separate follow-up issue or
a needs-decision item, and it is not added to the draft's body. The review of
a roadmap body revised only by writing child numbers into `## Tracks` covers
only `## Tracks` and does not count toward this cap. For a verification
review, the caller adds two kinds of string to the packet's `constraints`
array: one `verification scope: <heading of each changed section, separated by
semicolons>` string, and one `answered finding: <claim> (draftSection:
<heading>)` string for each `fixed` ledger entry that the revision answers.
With no ledger, it sends only the scope string. A change that no heading of
the revised draft names, such as the title, the readiness bucket, or a removed
section, goes in the scope string as `title`, `readiness bucket`, or
`removed: <heading>`. Carrier re-authoring and the
rewrite of a held body each start a new count for the draft they review. A
review that fails or cannot finish does not use up the round or a
verification review. The rewrite of a held body is a rewrite that this
contract orders for a held target, as in Human-dependency isolation or Rework
adoption of a retained decision source; a revision under the Disposition rule
does not start a new count.

**Premise check.** Before a finding, or a residual that depends on a test
result, is recorded, reproduce the result with the test command that the
repository documents for its own tests. In the source repository that is the
`test:scripts` invocation in `package.json`, including its isolation import.
An installed copy in another repository uses that repository's own test
command. A result from any other invocation is not evidence. A finding that
does not depend on a test result needs no reproduction.

**Finding evidence.** Each finding names its evidence: a quoted line with its
`path:line` in the current tree, a command with its output, a live GitHub
record, or a concrete case that contradicts an acceptance criterion. For a
finding without evidence, the author runs a quick check. If the check shows
the problem, the author fixes it. Otherwise the author records the finding
as `rejected`, with the check's command and output as its evidence.

### Resolver

When a helper runtime can run it, resolve the delegate with
`idd-issue-authoring-delegate`. In this source repository the
equivalent is:

```sh
node scripts/idd-issue-authoring-delegate.mjs [--policy <path>] [--no-user-global]
```

The helper resolves `issueAuthoring.adversarialReview.delegate`. It
does not invoke the command, does not read a branch diff, and does not
read `critiqueLoop.delegate`.

If that resolver cannot be run (`instructions-only`, or the helper is
not available), use the agent-native reviewer or a structured
self-critique. A missing resolver is not a delegate failure.

`usable: false` (`not-configured`, `repository-local-explicit-disable`,
or `invalid-repository-local-delegate`) keeps that same native reviewer
or structured self-critique. An unusable delegate is not a failed
review.

When `usable` is true, apply one of four modes. They match the C/E
critique-delegate modes, for this delegate only. Whenever both
mechanisms run, union their findings.

| mode                 | delegate succeeded           | delegate failed              |
| -------------------- | ---------------------------- | ---------------------------- |
| `fallback` (default) | native reviewer does not run | native reviewer runs         |
| `combined`           | both run                     | both run                     |
| `on-success`         | both run                     | native reviewer does not run |
| `never`              | native reviewer does not run | native reviewer does not run |

Delegate failure applies only after `usable: true`. It means a missing
command, a non-zero exit, a timeout, cancellation, or findings that
cannot be read as a list. A readable empty list is a clean verdict. If
no mechanism that actually ran returns a readable list, stop
publication of the target. Do not create the target issue, do not update
its body, do not apply or remove a label on it, and do not append an
authoring marker for it. An issue that already exists under the
authoring hold keeps that label and its previous body. A failure is never
a clean review. Remaining held means the candidate does not become a
released, discoverable issue. The caller, never the reviewer, then
publishes the target's drafts in a draft carrier marked `Review: not
reviewed`, unless they already sit in one or one of the two local-draft
exceptions in [Draft carrier](#draft-carrier) applies; that carrier is the
only issue a failed review may create.

The reviewer must be read-only and review-scoped. It returns a findings
list only. It must not create or update issues, change labels, or
append authoring markers. This is a trust-based contract, not an
enforced sandbox: the configured command runs in the caller's
environment as executable configuration, so nothing in this workflow
technically stops it from mutating, and a prose-only restriction in a
dispatch prompt does not reliably stop a context-inheriting reviewer
either. Prefer a non-context-inheriting reviewer, and run the reviewer
under a read-only capability or sandbox wherever the harness offers
one.
issue #3448 records the observed risk: a context-inheriting
no-mutation dispatch can still publish.

Bound the delegated command with
`issueAuthoring.adversarialReview.waitCeiling`.
Use the resolver's `waitCeiling` when resolution ran, otherwise the
default `PT20M`. Enforce it through the caller's own bounded wait and
cleanup. Do not wrap the configured command in a timeout utility, the
same principle as issue #3449. This ceiling does not read
`critiqueLoop.subagentWaitCeiling`, and a user-global ceiling is
ignored. Use the same caller-side bound for the native reviewer, so a
hung native pass is not an unbounded substitute.

**Input.** The caller runs the resolved `command` as a shell command with
its working directory set to the root of the repository checkout the draft
is being authored for. It passes no extra argv and no file path, writes
exactly one UTF-8 JSON object to the command's stdin, and closes stdin. The
object has three fields: `title` (string, the exact candidate title), `body`
(string, the exact candidate body), and `packet` (object). `packet` has five
fields: `goal` (string), `constraints` (array of strings: confirmed
constraints and design choices), `evidence` (array of strings: evidence or
file references, where a file reference is a repository-relative path),
`relationships` (array of strings: relationship context for a multi-issue
set, empty for a single issue), and `checklist` (array of strings: the
issue-authoring critique checklist items). All eight fields are required,
`title`, `body`, `goal`, and every array item are non-empty strings, an array
itself may be empty, and no other field is allowed at either level. The packet
stays the bounded set defined above: it never carries the whole conversation
or unbounded work instructions. The shape is published as the
[issue-authoring review input schema][issue-authoring-review-input-schema].
The `evidence` array may also carry `previously rejected:` strings, which
the [carry-forward rule](#carry-forward-of-rejected-findings) adds.
The `constraints` array may also carry the `verification scope:` and
`answered finding:` strings that **Round cap.** describes, and the delegate
evidence-instruction string that the `For a configured delegate` sentence
describes.

**Output.** The command writes free-form findings to stdout, read the same way
a subagent's critique response is read; no machine-readable output schema is
introduced. The failure meaning, the mode table, the wait ceiling, and the
no-mutation boundary above are unchanged.

The configured command is trusted executable configuration and may
transmit the supplied draft and evidence packet.

### Disposition

Record an explicit author disposition for every finding before
publication. When a disposition changes the title or body, run
`audit-authored-issue` on the revised text. When that revision changes
more than wording, run the scoped verification review that **Round cap.**
describes on the revised draft before the linter. That includes a change to
acceptance criteria,
candidate files, dependency edges, roadmap task-list or relationship
wiring, scope or the proposed change, or the readiness bucket.
Wording-only edits do not start another review. The body that enters
the linter is the reviewed body plus those wording-only edits.

A disposition for a repeat of a rejected finding follows the
[carry-forward rule](#carry-forward-of-rejected-findings): it cites the
ledger entry and re-reads that entry's evidence against the repository as it
stands now.

### Carry-forward of rejected findings

Each round gives a fresh reviewer only the packet, so the reviewer cannot
see how an earlier round dispositioned a finding. Without a record, a claim
that an earlier round rejected is raised again in a later round, often with
different wording. Observed 2026-10-13 in one drafting session (recorded in
issue `#4101`): the pin list for the policy audit was flagged in two rounds,
and the recovery path for an empty handle in three rounds, each time with
different wording, at about 100,000 reviewer tokens per round.

**Ledger.** During a drafting session, keep a findings ledger in the namespace
that [Ledger storage](#ledger-storage) allocates, one JSON file per draft, named
for that draft: its issue number once one exists, or, before then, a token that
no other draft uses, such as a freshly generated UUID. When the draft gets its
issue number, rename the file to that number and keep every entry. No two drafts
or concurrent workers share a ledger file. The ledger is never written to the
repository or to a marker. Each entry has these members: `claim` (one sentence),
`draftSection` (the heading the finding concerns), `round`, `draftVersion` (the
draft revision the finding was raised against, counted from 1; recorded for
audit only), `disposition` (`fixed`, `rejected`, or `deferred`), `evidence`
(required for `rejected`: a file and line, or a read-only command and its
output), and `decidedAt`. If the namespace or the ledger is lost, for example
after a restart, or after the session loses the identity record that
[Ledger storage](#ledger-storage) keeps, including through context compaction,
the ledger is empty and the review runs as it does without one.
Record an entry for every finding as soon as its disposition is decided, before
the next review round. A later disposition of the same finding updates that
entry.

**Packet.** For each `rejected` entry that has evidence, add one string to the
packet's existing `evidence` array, in every review mode:
`previously rejected: <claim> (draftSection: <heading>; evidence: <evidence>)`.
Keep each string to one line, shortening longer evidence to the line that
decides it. Do not add a field. The packet keeps its five fields, so the
input schema does not change. Only these strings are added to the packet
from the ledger, except the `answered finding:` strings that **Round cap.**
describes.

**Reviewer.** The checklist item above applies. A reviewer reports a finding
whose claim is identical to a `previously rejected:` string's claim, in the
same `draftSection`, as a repeat candidate that quotes that string. The
reviewer does not decide that the rejection still holds, and does not judge
whether the finding brings new information: the author applies the repeat test
to each reported repeat candidate.

**Repeat test.** A finding is a repeat only when its claim is identical to the
entry's claim, meaning the same substantive claim with wording ignored, and it
is in the same `draftSection`. A finding with a different claim, or only a
related topic in that section, is new. A finding that brings information the
earlier rejection did not address is new, even when its claim is identical to
an entry's claim. The author applies this test to each reported repeat
candidate.

**Author.** For each reported repeat candidate, first apply the repeat test.
Only a finding that passes it is a repeat. Then re-read the entry's evidence
against the repository as it stands now: the file and line, or the cited
read-only command re-run. If the evidence still holds, confirm that the
finding brings nothing the earlier rejection did not address, then record a
fresh disposition that cites the entry. The earlier disposition alone is not
proof. If the evidence changed, or the finding brings new information, the
finding reopens as a new finding.

**Carry-forward limits.**

- A rejected entry without evidence is not carried forward.
- A fixed entry is never carried forward; a verification review names it as an
  `answered finding:` string instead; the revised draft is checked against its
  claim again.
- A deferred entry stays open until the author decides, and a draft with an
  open deferred entry is not published.

### Ledger storage

A drafting session needs a private place for its ledger before the first ledger
write. This procedure needs one process that keeps the verified directory
handles and the exclusive lock open across every ledger operation of the
drafting session. An instructions-only or same-response self-critique run whose
commands run as separate shell calls cannot do this, because a handle or a lock
does not survive from one call to the next. Such a run, or any other run that
cannot keep them, decides this before any check below and stops the procedure
there: it creates no namespace and writes no ledger, and it never substitutes
pathname-based operations. It reports that no ledger is kept and runs the review
under the loss rule in the **Ledger** paragraph of
[Carry-forward of rejected findings](#carry-forward-of-rejected-findings): no
finding is carried forward, and every finding gets a fresh disposition. This
capability stop is not a storage stop: no storage was examined, so the review
can still finish. To keep a ledger, run the procedure and every ledger operation
in one long-lived process that follows the implementation notes below. If that
process ends before the drafting session does, the ledger is lost under the same
rule; never reopen the namespace by path. The rule against pathname-based
substitutes is preventive; no observed incident yet. Run the procedure once per
drafting session, before the first disposition is recorded. Every check below
fails closed: when a platform cannot supply one of the evidence values named
here, the storage is unreadable and the procedure stops.

**Evidence.** For each path, record its canonical path (symbolic links
resolved), its file type, its owner, its mode (POSIX) or ACL (Windows), plus
its ACL on any POSIX platform where the root checks below read one, its link
count, and its file identity (device and inode on POSIX, volume serial and file
index on Windows). A ledger's content is identified by its SHA-256. This
identity record lives only in the session's working context, never in a file, a
marker, or the repository. Loss of this record, including after context
compaction, is a lost-ledger trigger: the earlier namespace cannot be verified
again, so it is left untouched as evidence, and any new ledger goes in a new
namespace. The storage verdicts below decide whether to allocate one and under
which root; a missing record does not prove that no root was supplied. For Linux
root checks, also record the candidate root, each existing protected path, and
every nested mount point's mount ID, matching mountinfo fields, and derived
backing location; repeat the full inventory and comparison whenever the root
checks run.

**Roots.** A root is a directory that holds namespaces. A root that the user or
the runtime supplies, such as a named scratch directory or harness scratch
metadata, is the only candidate: if it is missing or fails a check, stop and
report under the storage verdicts below, and never try another root. Only when
session history affirmatively establishes that no root was supplied, try the
operating system's temporary directory, then the user state directory. The
temporary directory is the
absolute path returned by the runtime's standard-library temporary-directory
resolver or the equivalent OS API. The user state directory is
`$XDG_STATE_HOME`, else `$HOME/.local/state`, on POSIX, and `%LOCALAPPDATA%` on
Windows. One rule applies to every base variable here (`$XDG_STATE_HOME`,
`$HOME`, and `%LOCALAPPDATA%`): use it only when it is set, nonempty, and a fully
qualified absolute path, which starts with `/` on POSIX, or with a drive letter
and `:\` or with a UNC `\\` prefix on Windows. Skip any other value, including a
relative, drive-relative, or root-relative one, and never resolve it against the
current directory. The user state directory is used only when it already exists;
this procedure never creates it.

**Root checks.** A root must be an existing directory, not a symbolic link or
reparse point, whose canonical path lies outside every path reported by a
complete, successful `git worktree list --porcelain` run and outside every Git
directory. The trusted Git executable is the single absolute executable
resolved by the runtime's configured command lookup before the Git environment
is sanitized. Resolve it once, do not use a shell alias or function, and use
that same executable for every inventory command in this run. A command lookup
can be steered by the session's `PATH`, so before trusting the executable's
output, require that file and every directory on its canonical path to be owned
by the current user or a system administrator principal (POSIX UID 0; on
Windows, LocalSystem, TrustedInstaller, or the built-in Administrators group).
No user other than those principals may be able to write the file, and no
directory on that path may let another user rename or delete its entries: on
POSIX, none may grant group or other users write and search permission without
the sticky bit, and on Windows and macOS, none may have an ACL that lets another
user rename or delete child entries. If any of this cannot be
established, the protected-path inventory is unreadable. Run every inventory
command through that verified canonical path itself, never through the
looked-up path or a link to it, so that a link in a directory another user can
write cannot be retargeted after the check. The executable check is
preventive; no observed incident yet. Run that command
from the current worktree with that executable, `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`,
`GIT_CEILING_DIRECTORIES`, and `GIT_DISCOVERY_ACROSS_FILESYSTEM` unset, and
Git's diagnostic locale fixed to C (`LC_ALL=C` where supported). Require exit
status 0 and parse all records. A missing executable, nonzero status,
malformed record, or incomplete output makes the protected-path inventory
unreadable; stop instead of treating it as empty.

For each existing reported worktree, run
`git -C <worktree> rev-parse --path-format=absolute --git-dir` and
`git -C <worktree> rev-parse --path-format=absolute --git-common-dir` with the
same trusted executable and sanitized environment. Require each command to
exit 0 and return exactly one absolute directory path; include both paths in
the protected-path inventory and deduplicate by filesystem identity. Any
failure, missing common directory, or malformed output makes the inventory
unreadable. A common directory protects linked-worktree administrative
records under its `worktrees/` subtree, including records for a registered
worktree whose checkout path is confirmed absent. Keep that common directory
in the inventory. The separate Git-administration-directory gap was identified
during security review of PR #4728 on 2026-10-28 (preventive; no observed
incident yet).

Confirm the last part by running `git -C <canonical root> rev-parse --git-dir`
with `GIT_DIR`, `GIT_WORK_TREE`, `GIT_COMMON_DIR`, `GIT_CEILING_DIRECTORIES`,
and `GIT_DISCOVERY_ACROSS_FILESYSTEM` unset, and Git's diagnostic locale fixed
to C (`LC_ALL=C` where supported). A successful result means the root is
inside a repository and fails the root check. A nonzero result proves
non-membership only when it is either the exact standard `fatal: not a git
repository (or any of the parent directories): .git` diagnostic, or the exact
two-line filesystem-boundary diagnostic whose first line is `fatal: not a git
repository (or any parent up to mount point <path>)` and whose second line is
`Stopping at filesystem boundary (GIT_DISCOVERY_ACROSS_FILESYSTEM not set).`.
For the filesystem-boundary form, the reported mount point must be a verified
ancestor mount point of the canonical root. In either case, a no-follow walk
from the root through its ancestors must confirm that each is readable and
none is a Git directory or contains a `.git` entry (file or directory).
The filesystem-boundary diagnostic was reproduced with `/dev/shm` as a control
test during security review of PR #4728 on 2026-10-28 (preventive; no observed
incident yet).
If the walk finds Git metadata, cannot inspect an ancestor, or sees malformed
or ambiguous Git metadata, stop. Any other exit status or diagnostic,
including missing Git, permission, I/O, malformed repository metadata, or an
unclassifiable error, means the root is unreadable and must stop. Never treat
an arbitrary Git failure as proof that the path is outside a repository.

The root-ownership gap was identified during security review of PR #4728 on
2026-10-28 (preventive; no observed incident yet).

A sticky bit does not make a root owned by another local user trustworthy:
that directory owner can rename entries in the session namespace. The root
must be owned by the current user or a trusted system principal (POSIX UID
0 or the Windows LocalSystem SID), and must be writable by the current
user. On POSIX, reject a root that grants group or other users write and
search permission without the sticky bit, even when the current user owns
it. On Windows, reject a root whose ACL lets another user rename or delete child
entries. On Linux, a POSIX ACL entry for a named user or group is limited by the
ACL mask, which the group permission bits show, so the mode check above already
covers it. On macOS, an extended ACL entry can let another user delete child
entries without any change to the BSD mode bits: read the root's ACL from the
verified directory handle with Apple's
[`acl_get_fd_np`](https://developer.apple.com/library/archive/documentation/System/Conceptual/ManPages_iPhoneOS/man3/acl_get_fd.3.html)
and reject a root whose ACL lets another user rename or delete child entries.
On any other POSIX platform, the mode bits may not show ACL entries either, so
apply the same check through that platform's handle-based ACL call. When that
call reports that the root has no ACL (on macOS, `acl_get_fd_np` returns no ACL
with `ENOENT`), the root has no extended entries and the mode check decides. On
macOS or any other POSIX platform, any other failure to read the root's ACL
through the verified handle fails this check. If this permission evidence is
unreadable, stop.

**Mount aliases.** A canonical pathname can look external while a bind mount
exposes a worktree or Git administration directory, or while a nested mount
inside a worktree is also reachable through an external path. The nested-mount
gap was reproduced as a control test in an isolated Linux mount namespace during
security review of PR #4728 on 2026-10-28 (preventive; no observed incident
yet). Check the
backing location as well as the visible path. For every protected path (each
reported worktree path and each discovered Git directory), first compare its
normalized absolute lexical path against the candidate root using
component-aware containment, even when a worktree path cannot be opened. Then
walk each existing component without following symbolic links or reparse
points.

If that walk confirms a registered worktree path is absent after checking
its readable ancestors, retain the worktree record and its Git common
directory, mark the protected-path inventory incomplete, and stop before
evaluating any candidate root. A missing checkout does not rule out an
external bind mount of one of its subdirectories; a ledger in that alias
could be staged after the checkout is remounted.
This control gap was identified during security review of PR #4728 on
2026-10-28 (preventive; no observed incident yet). The stop message names the
missing path and this operator recovery step. An absent path can mean a deleted
checkout, a worktree moved by hand, or one on unmounted storage, so the operator
must confirm that the checkout was deleted: a moved worktree is repaired with
`git worktree repair <new-path>`, and unmounted storage is mounted again; neither
record is removed. For a deleted checkout whose record is detached, the operator
first points a backup ref at its `HEAD` commit, so removing the record cannot
leave that commit unreachable. A locked record refuses removal, so if the
record is locked, the operator reads its lock reason, stops when the reason says
the checkout may come back (for example, a checkout on removable media), and
otherwise unlocks it with `git worktree unlock <path>`. Never pass `--force`
twice, which removes a locked record without that check. Only then, holding any
lock the clone uses for worktree changes, the operator re-checks that the path
is still absent (`test ! -e <path>`) immediately before removing only that
record with `git worktree remove --force <path>`; if the path has reappeared,
the operator stops. The next run repeats the full inventory. Never use a plain
`git worktree prune` here: it is clone-wide, so it can also
remove other records, such as one whose checkout is only on unmounted storage,
before anyone has checked them (preventive; no observed incident yet).
Automation never prunes or removes worktree records, and this recovery does not
bypass claim or worktree recovery.

Automation must never prune or edit Git metadata. Access denial,
an I/O or device error, a symbolic link or reparse point, or any ambiguous
result makes the root unreadable and fails closed. An existing protected path
still needs the full canonical-path and backing-location checks below. For
each existing protected path, also inventory every mounted filesystem whose
mount point is equal to or component-contained beneath that path. Validate each
nested mount point by a no-follow walk rooted at its protected-path handle, and
include it as a separate protected backing location. A nested mount that has
disappeared, cannot be opened, or cannot be matched unambiguously makes the
root unreadable and fails closed. Missing-path handling is preventive; no
observed incident yet.

On Linux, enumerate every `/proc/self/mountinfo` entry whose decoded mount
point is equal to or component-contained beneath an existing protected path.
For the candidate root, each existing protected path, and every such nested
mount point, obtain a mount ID from an already-open directory handle using
`statx(2)` with `AT_EMPTY_PATH`. When `statx` fails or does not provide
`STATX_MNT_ID`, read the single decimal
`mnt_id` field from `/proc/self/fdinfo/<fd>` for that same open
handle. Require either source to yield a valid ID, then read the matching
entries in `/proc/self/mountinfo` and verify that each handle's canonical path
and mount ID match the parsed entry. Dedupe repeated entries by mount ID;
conflicting mappings are ambiguous. Decode mountinfo's escaped fields, and
require each path to be at or below its entry's mount point. Map a path to its
backing location by joining the entry's `root` with the path relative to
its `mount point`, paired with the entry's `major:minor` device identity.
Reject the
candidate root when its backing location is equal to or below any protected
backing location on the same device, including each nested mount point's
backing location. This detects a bind-mounted alias
without rejecting a candidate merely because it is on a different mount from
`/`. Do not use `RESOLVE_NO_XDEV` as a blanket cross-mount rejection: an
operating-system temporary or state directory may legitimately be on another
mount. If neither mount-ID source works, mountinfo cannot be read, a mount
entry cannot be matched, or the mapping is ambiguous, treat the root as
unreadable and fail closed. On other platforms, use native mount or volume
evidence to enumerate nested mount points beneath each existing protected path
and make the same backing-location comparison; if the full inventory or
comparison cannot be established, fail closed. The mount-ID fallback is
preventive; no observed
incident yet. See [`statx(2)`](https://man7.org/linux/man-pages/man2/statx.2.html),
[`/proc/self/fdinfo/<fd>`](https://man7.org/linux/man-pages/man5/proc_pid_fdinfo.5.html),
[`/proc/self/mountinfo`](https://www.man7.org/linux/man-pages/man5/proc_pid_mountinfo.5.html),
and [`openat2(2)`](https://man7.org/linux/man-pages/man2/openat2.2.html).

For this contract, native mount or volume evidence means an OS-provided
inventory of every nested mount beneath each existing protected path plus a
stable volume identity and backing path for each verified open handle; device
numbers alone are insufficient. If that inventory or comparison cannot be
established, fail closed. On macOS, get a verified handle's canonical path from
the handle itself with `fcntl` and `F_GETPATH`, and compare that path with the
inventory; if the call fails, stop. Never reopen the path by name to establish
it.

**Storage verdicts.** Classify each supplied root and namespace with exactly one
verdict:

| Input                                                                                                                                                                 | Verdict                                    | Action                                                                                                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| A supplied root that exists and passes the root checks                                                                                                                | Supplied verified storage                  | Create a new namespace under it (step 1).                                                                                                                                                                                      |
| No root was supplied for this session, and the session has no identity record                                                                                         | No previously supplied allocation          | Allocate under the first candidate root that passes the root checks (step 1).                                                                                                                                                  |
| The identity record is unavailable, including after context compaction, and retained history does not establish whether a root was supplied                           | Identity unknown                           | Stop before any ledger write and allocate nothing. Ask the operator whether a root was supplied, then classify again; until then, the review runs without a ledger under the loss rule. Never infer that no root was supplied. |
| A supplied root is missing or fails a check, or a namespace, ledger, or lock file of this session has an identity different from its record (see the ownership cases) | Unsafe, conflicting, or unreadable storage | Preserve everything, report the canonical path and exact failing evidence, and treat the review as unable to finish (see below). Never fall back to another root.                                                              |

A namespace from another session is never reused, and a new session has no
identity record to reuse. An older namespace is left untouched as evidence.

**Step 1 — allocate a namespace.** Re-check the root before creating anything in
it: its canonical path and identity must match the root checks, or the procedure
stops. Resolve the whole root path from a trusted filesystem root or volume handle:
on POSIX, open each component relative to the preceding verified handle with
`O_DIRECTORY | O_NOFOLLOW`, or use Linux `openat2(2)` with
`RESOLVE_NO_SYMLINKS | RESOLVE_IN_ROOT` from a trusted `/` descriptor (see
[openat2(2)](https://man7.org/linux/man-pages/man2/openat2.2.html)).
On Windows, open each component relative to a trusted volume or root handle
with `NtCreateFile` and `OBJ_DONT_REPARSE`.
Applying `O_NOFOLLOW` only to the final component is insufficient. If the
platform cannot prove that no component was followed, fail closed. Then open
the root as a directory handle without following a symbolic link or reparse
point through that verified component walk, and confirm its identity, canonical
path, and backing location from the root checks. Create
`issue-authoring-<uuid>` relative to that handle with exclusive, non-recursive
directory creation, never `mkdir -p`. Make the namespace owner-only as part of
creation: use POSIX mode 700, or on Windows pass an explicit security descriptor
through `OBJECT_ATTRIBUTES.SecurityDescriptor`, with a DACL granting access
only to the current user and both `SE_DACL_PRESENT` and `SE_DACL_PROTECTED` set
on that descriptor. If the platform cannot apply this restriction before the
directory is visible, fail closed. Open it relative to the root handle
without following links, then
record its canonical path, file identity, type, link count, owner, and mode or
ACL. Check that the mode or ACL is owner-only, its canonical path is the root
path plus the bare name, it lies outside every worktree and git directory, and
it is on the same device as the root. If any check fails, preserve the namespace
and report its path and the exact failing evidence; mark this candidate failed.
Do not remove it by path.
Retry with a fresh UUID only when the name already exists, at most three times.
Any other failure ends that attempt. If a root was supplied, stop and report
its path and error; do not try another root. Only when session history
affirmatively establishes that no root was supplied may the next candidate be
tried. When every candidate fails, stop and report each attempt's path and
error.
Keep the namespace handle open for the ledger
operations below. Create a stable `ledger.lock` file relative to this handle
with exclusive, no-follow, owner-only creation. Record its canonical path,
identity, type, owner, and mode or ACL; verify those values before use. Never
replace or unlink this lock file. If it cannot be created and verified,
preserve the namespace and stop.

**Step 2 — create the first ledger.** Each draft has its own ledger file,
`<uuid>.json`, in the namespace. Create it through the verified namespace
handle below, with exclusive creation and no-follow behavior.
Make every ledger file owner-only at creation: use POSIX mode 600, or on
Windows pass an explicit protected security descriptor through
`OBJECT_ATTRIBUTES.SecurityDescriptor`, with a DACL granting access only to the
current user and both `SE_DACL_PRESENT` and `SE_DACL_PROTECTED` set on that
descriptor. After opening the new file, verify its owner and owner-only mode or
ACL before writing its first byte. Record its canonical path, file identity,
type, link count, owner, mode or ACL. Write `[]`, then record its SHA-256. If the
platform cannot bind creation to the namespace handle or make the file private
before it is visible, treat storage as unreadable. If this step fails, the
partial-state rule below applies.

**Ownership check before each ledger operation.** Before every ledger read,
write, copy, rename, or unlink, acquire the namespace lock and compare the
namespace, lock file, and ledger with their records:

- The namespace's canonical path matches its record, no component of that path
  is a symbolic link or reparse point, and its file identity matches.
- The `ledger.lock` file is a regular file with its recorded identity,
  canonical path, owner, and owner-only mode or ACL, and has link count 1.
- The ledger is a regular file, not a symbolic link or reparse point, with a
  link count of 1, the recorded file identity, and its recorded owner-only mode
  or ACL.

Path checks alone do not bind a later operation to the checked directory. Use
native handle-relative operations with exclusive creation and no-follow checks
for child reads, temporary-file creation, replacement, copy, and unlink; never
reopen a child through the namespace path between validation and the operation.
All implementations must use this same stable lock for every ledger operation.
Acquire it exclusively before reading or changing ledger entries, recheck
ownership and hashes while holding it, and keep it held through the replacement
or unlink and its verification. On POSIX, use Python's
[`fcntl.flock`](https://docs.python.org/3/library/fcntl.html#fcntl.flock) with
`LOCK_EX` on the verified lock handle; on Windows, use Microsoft's
[`LockFileEx`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-lockfileex)
with an exclusive lock
on a fixed byte range of that handle. If the lock file identity changes, the
lock cannot be acquired, or the platform cannot provide the required exclusive
lock, preserve all entries and fail closed. POSIX locks are advisory, so every
writer following this contract must acquire this lock; the lock file remains
with the namespace.
On POSIX, a standard-library Python implementation can use `os.open`,
`os.mkdir`, `os.stat`, `os.rename`, and `os.unlink` with directory-descriptor
parameters. Before allocation, confirm that every required function supports
the relevant descriptor parameters and that `os.stat` supports
`follow_symlinks=False`; open directories with `O_DIRECTORY | O_NOFOLLOW` and
new files with `O_CREAT | O_EXCL | O_NOFOLLOW`. Python documents `dir_fd` as
Unix-only in its [`os` reference](https://docs.python.org/3/library/os.html#os-supports-dir-fd).
On Windows, use a native binding that opens or creates child names with
`NtCreateFile`, setting `OBJECT_ATTRIBUTES.RootDirectory` to the verified
directory handle and `OBJ_DONT_REPARSE` in its attributes. Use
`CreateDisposition=FILE_CREATE` for exclusive child creation; create a
directory with `FILE_DIRECTORY_FILE`. For every ledger file creation — the
initial or recreated ledger, temporary replacement, and issue-number copy —
also pass an explicit protected owner-only security descriptor through
`OBJECT_ATTRIBUTES.SecurityDescriptor`. The namespace DACL does not establish
that a child file is private. Verify each created file's resulting owner-only
DACL before writing to it, and preserve that ACL in the ownership record. If
the descriptor cannot be applied at creation or the resulting ACL is not
owner-only, fail closed and preserve the entry. After the final identity and
SHA-256 checks, replace the owned ledger via `SetFileInformationByHandle` on
the verified temporary-file handle with `FileRenameInfo`,
`ReplaceIfExists=TRUE`, and `FILE_RENAME_INFO.RootDirectory` set to the namespace
handle. Open that file handle with `DELETE` access. After verifying
the copied issue-number file, mark the verified source handle for deletion with
`SetFileInformationByHandle` and `FileDispositionInfo` (`DeleteFile=TRUE`); it
also requires `DELETE` access. If access or an operation fails, preserve the
files and stop. See Microsoft's [`OBJECT_ATTRIBUTES`](https://learn.microsoft.com/en-us/windows/win32/api/ntdef/ns-ntdef-_object_attributes),
[`FILE_RENAME_INFO`](https://learn.microsoft.com/en-us/windows/win32/api/winbase/ns-winbase-file_rename_info),
[`NtCreateFile`](https://learn.microsoft.com/en-us/windows-hardware/drivers/ddi/ntifs/nf-ntifs-ntcreatefile),
[`Security Descriptors for New Objects`](https://learn.microsoft.com/en-us/windows/win32/secauthz/security-descriptors-for-new-objects),
and [`SetFileInformationByHandle`](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-setfileinformationbyhandle)
references. Keep the directory handle open through each operation, then verify
that its path still resolves to the same canonical location outside every
worktree and git directory, including by backing-location comparison. If any
value changes, preserve the ledger and all copies, stop, and report. If the
host cannot bind an operation to the verified handle or supply the required
evidence, treat the storage as unreadable and stop.

The cases below are preventive; no observed incident yet records any of them, so
none is cited. Each mismatch falls under one of the cases below. On a mismatch,
preserve the ledger and any unverified temporary entry; never recurse into a
directory or adopt an entry this session did not create. Cleanup may remove only
an entry created by this session whose recorded identity still matches, under
the specific rules below. If cleanup cannot be verified, leave the entry and
report it.

- **Owned and unchanged.** The file identity and SHA-256 both match. Continue:
  write the complete new JSON to a new exclusively created, owner-only
  temporary file in the namespace, then verify and record its canonical path,
  identity, type, link count, owner, mode or ACL, and SHA-256. Immediately before
  replacement, while holding the exclusive namespace lock, repeat the ownership
  check and verify that the existing ledger's
  identity and SHA-256 still match the records, and that the temporary file
  still matches its records. On any mismatch, preserve both files and stop
  without replacement.
  Replace the ledger
  by renaming the verified temporary file over it, then record the new identity
  and SHA-256. Remove the temporary file only when this write created it, its
  recorded identity still matches, and the rename failed.
- **Owned but edited.** The file identity matches but the SHA-256 differs. Do
  not overwrite it. Preserve it, treat the review as one that cannot finish, and
  report its canonical path.
- **Missing (lost).** The record says this session created the ledger, but its
  path is now absent. Treat it as a lost ledger: recreate an empty ledger at the
  same path with exclusive creation, and the review starts empty under the
  existing loss rule in the Ledger paragraph above. A missing destination
  therefore succeeds. If the namespace itself is absent, allocate a new one
  (step 1).
- **Unowned.** Something already exists at the name this session would create,
  or a file appears in the namespace that this session did not record. Refuse.
  Do not read it as a ledger, adopt it, rename it, or delete it. Preserve it,
  treat the review as one that cannot finish, and report.
- **Replaced.** The path exists with a file identity or file type that differs
  from its record. Treat it as a conflict with another owner. Refuse, preserve
  both entries, and report.
- **Linked leaf.** The ledger is a symbolic link or reparse point, or its link
  count is above 1. Refuse. Never follow it or write through it. Report.
- **Linked parent.** A component of the namespace path is a symbolic link or
  reparse point, or the canonical path differs from the record. Refuse. Report.

**Partial first ledger.** When allocation succeeds but the first ledger cannot
be created safely (its exclusive creation fails, or its first write fails), keep
the namespace and any partial file, delete nothing, and report the exact path
and error. The review counts as one that cannot finish.

**Rename to the issue number.** Once the draft has its issue number, hold the
exclusive namespace lock from before creating the destination through its
verification and the final source unlink. Copy the
verified ledger to `<number>.json` with exclusive, owner-only creation, write
the same content, verify the resulting mode or ACL, and confirm that the copy's
SHA-256 equals the source ledger's recorded SHA-256. Record the copy's canonical
path, identity, type, link count, owner, mode or ACL, and SHA-256. If
`<number>.json` already exists, keep the `<uuid>.json` file, never
overwrite or adopt the existing file, and stop before publication to report the
conflict. Immediately before unlinking the source, verify that the namespace
identity still matches, the source identity and SHA-256 still match their
records, and the destination is a regular file with link count 1, the recorded
identity and SHA-256, and the canonical path `<namespace>/<number>.json`; also
confirm that the destination's SHA-256 still equals the source ledger's
recorded SHA-256. If any check fails, preserve both files and stop.
Unlink the source only after all checks pass. If the unlink fails, preserve both
files and report the error. The destination `<namespace>/<number>.json` is
authoritative only while its recorded identity and SHA-256 still match; treat
the source as a preserved, non-authoritative duplicate and perform no further
ledger writes. If the destination cannot be verified, stop without using either
copy.

**A review that cannot finish.** A storage stop, an unowned or conflicting
ledger, a failed first ledger, a copy that does not match its source, or a
failed source unlink means the review cannot finish. After a failed source
unlink, only the verified destination ledger at the canonical path recorded in
the identity record is authoritative; preserve the source duplicate and stop
all writes. The target is then not published as reviewed: its drafts go into a
draft carrier marked `Review: not reviewed` (see [Draft carrier](#draft-carrier)),
and the final message reports the namespace path, exact failing evidence, and
the drafts' local paths.

**Scope.** The procedure never automatically deletes an older or abandoned
namespace and adds no durable session registry. A lost identity record is not
permission to guess the supplied root or reuse another session's namespace.
Missing-worktree recovery is operator-only as described above. The procedure
may remove only a newly created entry whose recorded identity still matches, as
stated above.

Structural checks and a live run differ: the repository tests in
`tests/consistency.test.mts` confirm that these rules stay written in the
bundle, but they never run an authoring session. Only a live authoring run shows
that the storage procedure allocates a namespace and writes a ledger.

## Mechanical pre-publish gate

Before publishing a drafted `ready` **orphan, roadmap, or child** body
(the shapes the linter supports), run the `audit-authored-issue`
linter against it when a helper runtime is available. Before publishing
a draft carrier (the `carrier` shape, described below), also run it
with `--shape carrier`; a carrier is never published without that
check. Before newly
publishing a body into the **`needs-decision`** or **`blocked-by-human`**
bucket instead, also run it, passing
`--expect-bucket <needs-decision|blocked-by-human>` (choose the one
matching value): without this, the two mechanical
checks below that key off the `authoring-bucket` marker
(see [Authoring-bucket marker](#authoring-bucket-marker)) never
actually fire in practice, since a non-`ready` body is otherwise never
run through this gate at all — exactly the gap that let #2636/#2637
publish without their required label (#2639 follow-up). `--expect-bucket`
requires the matching marker to be present, failing when it is absent
or disagrees; omit it for a `ready` publish or an edit to an
already-published legacy body, where the marker stays optional and
fail-safe on absence as documented in that section. `deferred` and
`out-of-scope` bodies are not audited by this gate either way. It
mechanically re-checks a subset of the structural rules this contract
states in prose — the autopilot-suitability marker's
exactly-one/coherent-value rule, the one-directional check that a
suitability score of `1` (or an `authoring-bucket: blocked-by-human`
marker, when present) carries the configured `blocked-by-human` label
(it does not check the reverse: a non-`1` score paired with the label
still passes), the equivalent one-directional check for
`authoring-bucket: needs-decision` and the configured
`needsDecisionLabelName` label, markerPrefix consistency across every
authoring marker, the declared shape's required section headings, the
roadmap-id/blocked-by dependency-marker rules, visible/hidden line
agreement for the suitability and effort footers, and the
candidate-file count of a child or an orphan against the
[over-scope split threshold](#effort-hint) for its `S`/`M` effort hint
(`effort-candidate-file-limit`) — so a weak model does
not have to hold every rule in its head at once while drafting.
With `autopilotSuitability.effortL: refuse`, `effort-l-ready` also refuses
a `ready` orphan or child body whose coherent effort marker is `L`. Roadmaps,
audits run with `--expect-bucket`, and bodies routed to a human bucket (a
coherent `needs-decision` or `blocked-by-human` authoring-bucket marker, or a
suitability score of `1`) are exempt.
The linter also checks every live defer-source comment against the shared
defined-value set and requires its single `Refs` origin. For
`review-needs-decision`, pass `--origin-issue <number>` matching that
`Refs` issue; the check also requires the configured authoring label and
the matching needs-decision bucket marker.

For every `needs-decision` body lint — initial Stage 1 publication,
re-lint while held, and the Stage 2 release checklist — pass
`--expect-bucket needs-decision` and both `--label` values: the
configured authoring label and configured needs-decision label. The
same rule applies to `blocked-by-human` with its matching expected
bucket and labels.

Before publishing a confirmation issue (the `confirmation` shape, described
under [Auto-decide confirmation issue](#auto-decide-confirmation-issue)), run
the linter with `--shape confirmation --current-repo <owner>/<repo>` and the
configured confirmation label with `--label`. A label collision or an unreadable
policy file fails the check. Do not pass `--expect-bucket` with this shape. To
check an appended record comment, run the linter with `--confirmation-record`
and the expected class and source, as that section describes.

It also emits a **failing** finding, `dependency-line-grammar`: a
`Blocked by`/`Depends on` mention that the shared line-anchored grammar
(`dependency-grammar.mjs`, the same grammar every Discover helper uses
to resolve a real dependency) would never resolve fails the audit
outright, naming the offending line number. This covers a mid-line
mention (the keyword appears after other prose, or hidden inside an
HTML comment), a near-miss line at the otherwise-correct position (an
emphasis-wrapped keyword, a hyphenated/camelCase spelling such as
`Blocked-by` or `BlockedBy`, a full-width colon, or a Markdown-link
reference instead of the three plain forms the grammar accepts), and a
cross-repository token on an otherwise well-formed line — the last one
only when the caller supplies `--current-repo` and it does not match,
since without that context a qualified reference is treated as
unverifiable rather than malformed (the same precedent this contract's
own `roadmap-tracks-parse` check already follows for an unverifiable
qualified reference). A real
`<!-- <marker-prefix>-blocked-by: ... -->` roadmap marker (see
[Required dependency encoding](#required-dependency-encoding)) is never
mistaken for a near-miss, even when its own value happens to look like
an issue reference (e.g. `<!-- idd-skill-blocked-by: #12 -->` — the
extractor behind this marker accepts any non-whitespace value, with no
format restriction): the check masks every well-formed marker of this
shape out of its near-miss scan before running it, using the same
pattern the marker's own extractor matches against, so the marker's
value is never read as the required trailing reference in the first
place. Unlike `prose-dependency` below, `dependency-line-grammar` is
not advisory: it flips `passed` to `false` and the linter's exit code
the same as any other structural check above.

For the `orphan` and `child` shapes, the linter also runs the same A4
viability and A4.5 suitability evaluators the IDD discover phase runs
later, at claim time (`triage-title-missing`, one
`triage-a4-<criterion id>` finding per A4 criterion, and one
`triage-a45-<check id>` finding per A4.5 check) — so a body that would
fail A4 or A4.5 at claim time is caught here, before it is ever
published, instead of only after. `triage-a45-duplicate_or_superseded`
(Check 4) always reports "not applicable" (it needs a live repository,
which this offline linter never has); the `roadmap` shape reports every
one of these findings as not applicable, since Discover never routes a
roadmap node through A4 or A4.5 in the first place. A title is required
for these checks to actually evaluate: pass `--title`, or lead the
drafted body with a `# <title>` line (see the command example below);
without either, `triage-title-missing` fails and every `triage-a45-*` finding
reports "not evaluated" instead of a noisy Check 2/Coherence cascade
(the three `triage-a4-*` findings still evaluate normally, since A4's
criteria are title-independent). With `--expect-bucket`, a failing
triage finding is downgraded to a warning instead of failing the
report, mirroring how this linter already treats a bucket body as
deliberately non-ready everywhere else.

For the `carrier` shape, the linter checks a **draft carrier**: an
issue that holds drafts which cannot yet be published as their final
issues, labelled with the configured authoring-only label
(`labels.authoringOnlyLabelName`, default `status:authoring-only`).
Reviewed drafts kept only in local files are lost, and a duplicate
search cannot see them (observed on the follow-up for roadmap
`#4079`, 2026-10-13). A carrier is never an execution candidate, so the
ready-shape checks above do not apply to it, and every triage finding
reports "not applicable". Its checks are `carrier-marker` (the hidden
`<!-- {prefix}-draft-carrier: v1 -->` marker, exactly once),
`carrier-forbidden-markers` (no suitability, effort, roadmap-id,
blocked-by, or authoring-bucket marker or footer outside code),
`carrier-release-condition` (the `## Release condition` section holds
only `Blocked by` declarations, and is empty when the drafts can be
re-authored now), `carrier-drafts` (each `###` subsection under
`## Drafts` has exactly one `Review:` line, one `Shape:` line, and one
top-level fenced draft, not indented into a list item or quoted in a
blockquote), and `carrier-label` (when `--label` values are given, one
of them is the configured authoring-only label). The carrier also needs
the `## Review ledger` heading, and its `## Drafts` and `## Release
condition` headings each appear once. Content inside an HTML comment
is not structure: a heading, draft, or line hidden in a comment does
not count. `--shape carrier` cannot be combined with `--expect-bucket`,
because a carrier has no readiness bucket.

The linter also emits one **advisory, warning-severity-only** finding
(`prose-dependency`): it flags an issue/PR reference (`#<digits>` or a
full GitHub issue/PR URL) that appears near coordination language (for
example "before", "after", "once", "until", "predates", "gate"/"gated",
"requires", "lands first") with no corresponding encoding for that
reference as one of four recognized forms: a `Blocked by #NNN` line, a
`Depends on #NNN` line, a task-list checkbox item (`- [ ] #NNN`), or a
`Refs #NNN (non-blocking)` line — the same forms
`extractBlockedByIssueNumbers` / `extractDependencyIssueNumbers` /
`extractNonBlockingReferenceIssueNumbers` already recognize elsewhere
in this contract. A task-list checkbox counts regardless of which
heading it sits under, so a roadmap's own `## Tracks` membership list
already satisfies this — it is not a separate "dependency-only" list.
Use `Refs #NNN (non-blocking)` (multi-target: `Refs #NNN, #NNN
(non-blocking)`) for a reference that is deliberately informational —
a roadmap narrative naming a related, currently-blocked follow-up
issue with no ETA, for example — never for a real dependency: unlike
the other three forms,
`discover-roadmap-graph.mts`'s traversal never enters this reference's
target at all, so it cannot become an A1.5 closure-audit blocker, and
this check treats it as already-encoded the same as the other three
forms (#2236). This catches the pattern this contract's own
[Hidden human-dependency validation](#hidden-human-dependency-validation)
check 4 warns about in prose — a hard precondition stated only in
narrative text, not encoded as a real dependency marker. A full-URL
reference is inherently local only when it actually names the current
repository, since a cross-repo dependency cannot be encoded with these
repository-local markers at all — flagging it would recommend an
impossible fix. When the caller supplies the current `owner/repo`
(`--current-repo`, defaulting to `$GITHUB_REPOSITORY` in CI), a
full-URL reference naming a different repository is never flagged;
without that context, a full-URL reference is still flagged by
default (unchanged behavior) — unless its issue/PR number happens to
already appear as a local `Blocked by` / `Depends on` / task-list
marker elsewhere in the body, in which case it is treated as already
encoded like any other match. A Markdown link's target may carry
trailing content after the issue/PR number and before the link's
closing paren — a URL fragment (`#issuecomment-123`), a trailing `/`,
or a quoted link title (`"..."` or `'...'`) — and the link is still
recognized as one match; without this, the label's own bare `#NNN`
would otherwise leak through to the bare-`#` check and be misjudged
independently of the link's (possibly cross-repo) target. A local
`owner/repo#N` shorthand (e.g. `kurone-kito/idd-skill#4321`) is also
recognized, but with the reverse default from the full-URL case above:
it is flagged only when `--current-repo` is supplied **and**
case-insensitively matches `owner/repo`; naming a different repository,
or omitting `--current-repo`, always excludes it, since this shorthand
was never recognized at all before and a bare `owner/repo` cannot be
assumed local without confirmation. A reference-style Markdown link
(`[text][ref]` with a separate `[ref]: target` definition elsewhere in
the body) is recognized the same way as the inline-link form above,
including the same `currentRepo`-based local/cross-repo comparison; a
`ref` with no matching definition is left as literal text and falls
through to the bare-`#` check like any other unrecognized shape. A
quoted link title may contain a backslash-escaped quote matching its own
delimiter (`\"` inside a `"..."` title, or `\'` inside a `'...'` title)
without ending the title early and losing the rest of the link. An empty
or whitespace-only `--current-repo` (or `$GITHUB_REPOSITORY`) is treated
the same as omitting it entirely, rather than as a known repository that
can never match. A nested/child list item's reference is evaluated
together with its full ancestor chain's coordination-language text
instead of being scoped away from it, while a sibling bullet at the same
indentation — nested or top-level — still starts its own separate scope,
so a tight list (no blank line between sibling items) never reads two
consecutive bullets' coordination language as one continuous sentence.
This holds for every nested child under a given parent, at any depth — not
only the first. A continuation line resuming at an ancestor's own
indentation, after a deeper child has already opened, is attributed to
that ancestor rather than the deepest open child. A loose list (a blank
line between sibling items) preserves the same ancestor scope across
the blank line, as long as the following item's own marker is no deeper
than whatever is still open at the end of the preceding item — a
same-depth sibling, or a resumption at a shallower ancestor's own
level — and the preceding item ends in a list marker rather than
trailing plain prose (once plain prose follows the last marker, the
list reads as already having ended, so the blank line is not bridged).
A blank line directly followed by a more deeply indented marker is also
not bridged, to avoid grafting an unrelated item onto an open ancestor
as a false child. Unlike every other check above, a
`prose-dependency` warning never flips `passed` to `false` and never
changes the linter's exit code: it prompts the author to either
convert the prose into a proper dependency marker or consciously
confirm the reference is a mere breadcrumb.

For the `orphan` and `child` shapes, the linter emits a second
**advisory, warning-severity-only** finding,
`required-edit-candidate-files`. A required edit is a bullet that begins
`Required edit:` and names one backticked repository path (see
[Candidate files format](#candidate-files-format)). The finding names,
in one warning, each such path that `## Candidate files` does not list.
It reads the first backticked path of a bullet, including the bullet's
wrapped continuation lines, and compares the same normalized path keys
the effort count uses, so an `idd-template/` source and its mirror count
as one file. It ignores a bullet quoted in a code block or an HTML
comment, and it never warns a body that has no such bullet. Like
`prose-dependency`, it never flips `passed` to `false` and never
changes the linter's exit code, so publication still passes.

```sh
node scripts/audit-authored-issue.mjs --shape <orphan|roadmap|child|carrier> \
  --marker-prefix <resolved-target-prefix> \
  --config <target-checkout>/.github/idd/config.json \
  --title <drafted-title> --body-file <path-to-drafted-body> \
  [--label <label>]... [--expect-bucket <needs-decision|blocked-by-human>]
```

**Always pass `--config`** with the target repository's
`.github/idd/config.json`, even when the audit runs from another checkout.
The linter reads that file from the working directory by default. When the
file is absent or unreadable, `effortL` falls back to `allow`, so
`effort-l-ready` would not refuse an `L` body (preventive; no observed
incident yet).

Or, for npx/package-manager profiles, the equivalent
`idd-audit-authored-issue` command. Pass `--stdin` instead of
`--body-file` when the drafted body is not yet written to disk. Omit
`--title` when the drafted body already leads with a `# <title>` line
(the local convention `evaluateSuitabilityLocal`'s own dry-run mode
uses); for the `orphan` and `child` shapes, at least one of the two is
required for the `triage-a45-*` findings to actually evaluate (see
[Mechanical pre-publish gate](#mechanical-pre-publish-gate) above).
**Always pass `--marker-prefix`** with the prefix resolved under
[Target marker prefix](#target-marker-prefix): without it, the linter
falls back to reading `.github/idd/config.json` from the current
working directory, and if that file is missing or unreadable — for
example when running from an installed bundle without a local
checkout of the target repository's config — it silently defaults to
this source repository's own `idd-skill` prefix, which produces a
false pass or fail against the wrong prefix instead of an error.

**No helper runtime available (`instructions-only` profile).** The
linter cannot run without Node.js and the vendored `scripts/`
directory, and an `instructions-only` install is a first-class
supported fallback, not a degraded one. Unavailability is never a
waiver: manually re-verify the same checks listed above against this
contract's prose and the [Draft schemas](#required-draft-content)
before publishing. A draft carrier has no manual route: without a helper
runtime it cannot be published (see [Draft carrier](#draft-carrier)).

A `passed: false` report (or non-zero exit, or a failed manual
re-verification) means the draft is not ready to publish yet,
regardless of how complete the narrative reads — fix every reported
finding and re-run before treating the issue as `ready`. The linter (or
its manual equivalent) is a mechanical structural check, not a
substitute for the judgment-based checks above (human-dependency
isolation, codebase fidelity, reuse-first) — passing it is necessary,
not sufficient, for `ready`.

## Autopilot-suitability score

> **Status.** Active contract. Authoring **emits** the score footer
> and Discover **ranks and routes** candidates by it (roadmap #759,
> fully merged). The score stays advisory: it never bypasses the
> A4.5/A5 gates and is fail-safe on absence.

Authored issues carry a persisted **autopilot-suitability score**
from 1 to 5 (higher = more autopilot-suitable). It is the durable,
graded form of the **Autonomous completion** execution axis: the
author makes the judgment once, while context is fresh, so the
Discover phase can rank and route candidates by a cheap read
instead of re-deriving autonomy per candidate.

| Score | Meaning                     | Typical signals                                                                                                          |
| ----- | --------------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| 5     | Autopilot-ideal             | Fully specified; deterministic verification (tests/lint/CI/mechanical); no external systems; no human judgment; isolated |
| 4     | Strongly autopilot-suitable | Well-specified and verifiable; minor ambiguity resolvable from repo context; no external/human dependency                |
| 3     | Borderline / mixed          | Autopilot can likely finish but with notable judgment, weaker verification, or review-attention risk                     |
| 2     | Mostly human                | Agent may draft a partial result; completion needs human judgment, an asset, or review the agent cannot supply           |
| 1     | Human-only                  | Interactive credentials, real deployment, subjective/design/product judgment, or external coordination                   |

Scores below the configured discovery floor
(`autopilotSuitability.floor`, default `3`) designate
**human-oriented issues**: in autopilot runs Discover routes them
to humans rather than autopilot.

The score is recorded as a **footer at the end of the issue
body** — a visible line paired with a hidden, prefix-aware
machine marker, mirroring the `claimed-by` convention (visible
note + HTML marker):

```text
---

_Autopilot suitability: N / 5 -- higher is more autopilot-suitable;
below the configured floor is human-oriented._

<!-- {marker-prefix}-autopilot-suitability: N -->
```

Binding rules:

- **Authoritative value = the HTML marker**, read prefix-aware via
  `createMarkerRegex(markerPrefix, "autopilot-suitability")` exactly
  as `roadmap-id` / `blocked-by` are. `N` is an integer 1-5. The
  visible line is a human-readable mirror authoring keeps in sync;
  discovery parses only the marker.
- **Authoring marker, not operational marker.** This is body
  content like `roadmap-id`; it must never be added to
  `OPERATIONAL_MARKERS` in `scripts/protocol-helpers.mjs` or
  subjected to F4 minimization.
- **One source of truth.** A score of `1` must agree with the configured
  `blocked-by-human` label (default `status:blocked-by-human`); never
  publish a contradiction.
- **Advisory, never a gate.** The score only ranks/routes
  candidates. The A4.5 suitability gate and A5 claim safety checks
  still run unchanged on whatever issue is selected; a high score
  never bypasses a gate.
- **Fail-safe on absence.** A missing, non-integer, or
  out-of-range marker means "no score": Discover evaluates the
  issue the normal way and never skips it. Pre-existing issues
  with no score keep flowing.

Backfill is opportunistic: when an existing open issue without a
score footer is next edited by the authoring flow, add one. No
bulk backfill of the existing backlog is required. The claim-state
precondition still applies — never add the footer to the body of an
actively-claimed or open-PR issue; defer it to a follow-up instead.

## Effort hint

Authored issues may also carry an **effort hint** — an author-time
`S | M | L` size estimate, recorded once while context is fresh, that
Discover consumes as a **soft selection tie-breaker** so autopilot tends
to clear small issues first and leave large ones for a fresh session.
Effort is distinct from the autopilot-suitability score: suitability
captures _autonomy_ (can an agent finish unattended), while effort
captures _size_ (a fully-autonomous issue can still be large).

| Hint         | Scope                                                                                             | Uncertainty                                                                                        | Example signals                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- |
| **S** Small  | Touches one module or a small, contained file set                                                 | Little to no open design decision remains once the plan is drafted                                 | One module / a few files; a single reviewable change; little or no review back-and-forth expected   |
| **M** Medium | Touches a helper plus its callers, or one instruction surface together with its mirrors and tests | At most one open design decision remains, resolvable during planning without a separate hold       | A helper plus its callers, or one instruction surface with mirrors and tests                        |
| **L** Large  | Touches a new helper family, or spans a multi-file rewrite across several instruction surfaces    | Two or more open design decisions remain, or one decision whose resolution could reshape the scope | A new helper family, multi-file instruction rewrites, or work that tends to span many review rounds |

**Calibration note.** Observed agent token usage or wall-clock duration
from previously completed issues may be used to sanity-check a chosen
band, but those are calibration observations only, never the unit
itself: model speed shifts release to release, and concurrent agent
runs distort wall-clock comparison. Do not anchor a hint to a specific
token count or duration.

**Mis-scope routing.** An estimate that does not fit even the `L`
row's scope-and-uncertainty definition is a mis-scope smell: the draft
likely bundles multiple intents. Return to
[Decompose and Draft](#2-decompose-and-draft) and split at intent level
instead of publishing one oversized issue labeled `L`.

**Over-scope split threshold.** An orphan or child draft whose effort
hint is `S` or `M` must not list more candidate files than its row below
allows. Split an over-threshold draft into a held roadmap with children
before publication, so no loop session claims an oversized issue. The
count is the number of distinct paths the `## Candidate files` parser
extracts (see [Candidate files format](#candidate-files-format)), so keep
notes out of backticks. A body that is already the product of a split is
exempt when it carries a plain-text `Split out of #<n>` line (not inside
backticks or an HTML comment). The exemption is self-asserted, so a
reviewer confirms the referenced issue is the real parent. The rule
checks the child and orphan shapes, and only when a coherent hidden
effort marker is present (a draft with no effort footer is not checked);
it also checks a human-bucket child or orphan audited without
`--expect-bucket`. An `S` or `M` orphan whose section has no path fails
the rule outright, because a missing section hides the count.
`audit-authored-issue`'s
`effort-candidate-file-limit` check enforces this table, which is the
single source of the values.

| Effort | Maximum candidate files |
| ------ | ----------------------- |
| `S`    | 3                       |
| `M`    | 8                       |
| `L`    | not checked             |

This table is an authoring-time admission policy, and the fresh-discovery
`L` routing below is a planning policy. Neither is runtime authority: once a
session holds a claim, a path count over the estimate is advisory drift that
measures breadth, not intent, complexity, safety, or the ability to finish, so
it triggers one evidence-backed plan reassessment and never a release, held
split, `needs-decision` label, or count waiver on its own. A worker may split
only for a genuine reason (an independent deliverable, or an unresolved design,
ownership, security, resource, or validation blocker) with evidence of it. See
[the B3 rationale](https://github.com/kurone-kito/idd-skill/blob/main/idd-template/docs/idd-design-rationale.md#b3--scope-overrun-returns-to-authoring).

When the target repository sets `autopilotSuitability.effortL` to
`refuse` (the default is `allow`), an `L` child or orphan cannot be
published as `ready`: split the work into `S` or `M` issues (a roadmap
whose children are each `S` or `M` is also fine, since `effort-l-ready`
does not check a roadmap), or publish it in the human bucket that matches
the blocker: `needs-decision` for an open design decision, or
`blocked-by-human` when a person, credential, asset, or outside system is
needed.
`audit-authored-issue`'s `effort-l-ready` check enforces this. Under
`refuse`, autopilot Discover routes an `L` orphan candidate to humans;
roadmaps and roadmap children are not routed by this policy. See the
[2026-10-13 review-loop audit](https://github.com/kurone-kito/idd-skill/blob/main/docs/idd-design-rationale.md#review-loop-audit-2026-10-13).

The hint is recorded as a **footer at the end of the issue body** — a
visible line paired with a hidden, prefix-aware machine marker, beside
the autopilot-suitability footer:

```text
---

_Effort: S | M | L -- author-estimated size; a soft autopilot
selection tie-breaker only._

<!-- {marker-prefix}-effort: S|M|L -->
```

Binding rules:

- **Authoritative value = the HTML marker**, read prefix-aware exactly
  as `autopilot-suitability` is. `S | M | L` is upper-cased on parse.
  The visible line is a human-readable mirror authoring keeps in sync;
  discovery parses only the marker.
- **Authoring marker, not operational marker.** Like
  `autopilot-suitability`, it is body content and must never be added to
  `OPERATIONAL_MARKERS` or subjected to F4 minimization.
- **Soft tie-breaker, never a gate** (for Discover selection; see the
  exception below). Effort only reorders candidates **within** a single
  suitability-score band, after the score and optional desync rules and
  **before** the lowest-issue-number tie-break. It never crosses a score
  band or bypasses the A4.5/A5 gates. Effort never skips or gates, and a
  large (`L`) issue stays fully claimable when it is the only ready work. The
  one exception, which overrides the claims above, is an `L` orphan candidate
  in an autopilot run under `autopilotSuitability.effortL: refuse`, which is
  routed to humans instead of being selected, whatever its score. At publish
  time, two lints refuse a body that fails them:
  the [over-scope split threshold](#effort-hint) for `S`/`M` orphans and
  children, and
  `effort-l-ready` for `L` under `refuse`. Both run in attended and
  autopilot sessions alike; neither is Discover selection.
- **Fail-safe on absence.** A missing, non-`S|M|L`, or conflicting
  marker means "no effort hint": it sorts as the neutral middle, as-if
  `M`, per `idd-discover.instructions.md` A4 Step 2. Pre-existing issues
  with no effort footer keep flowing.

Backfill is opportunistic and follows the same claim-state precondition
as the suitability footer.

## Authoring-bucket marker

A newly authored issue in the `needs-decision` or `blocked-by-human`
readiness bucket (see [Readiness buckets](#readiness-buckets)) carries a
hidden, machine-readable **authoring-bucket marker** recording which of
those two axes applies, so `audit-authored-issue.mts` can mechanically
enforce the matching label the same way it already enforces
the configured `blocked-by-human` label (default `status:blocked-by-human`)
for a suitability score of `1`
(`checkSuitabilityBlockedByHuman`) — see
[Mechanical pre-publish gate](#mechanical-pre-publish-gate)'s
`--expect-bucket` flag for the enforcement path. `ready` and other
buckets omit the marker entirely; so does a legacy body already
published before this marker existed.

```text
<!-- {marker-prefix}-authoring-bucket: needs-decision|blocked-by-human -->
```

Binding rules:

- **Two axes only.** Scoped to the two buckets that require a label
  (`needs-decision`, `blocked-by-human`) — `deferred` and `out-of-scope`
  have none, so they carry no marker.
- **Folds the existing suitability-1 check.** When present, this marker
  decides `suitability-blocked-by-human`'s applicability instead of the
  suitability score: `blocked-by-human` requires
  the configured `blocked-by-human` label (default `status:blocked-by-human`)
  regardless of score; `needs-decision` means
  that check does not apply, even at a suitability score of `1`. Absent
  or malformed, `checkSuitabilityBlockedByHuman` falls back to the
  pre-existing suitability-1-only rule — no backfill onto issues
  published before this marker existed.
- **Authoring marker, not operational marker.** Like
  `autopilot-suitability`, it is body content and must never be added to
  `OPERATIONAL_MARKERS` or subjected to F4 minimization.
- **Fail-safe on absence, except when explicitly expected.** A missing
  or malformed marker means "no bucket": both mechanical checks above
  fall back to their pre-existing behavior. The gate's `--expect-bucket`
  flag is the deliberate exception — passed only for a body newly
  published into that bucket, it turns "no bucket" into a hard failure
  instead (`authoring-bucket-marker-required`).

Backfill is opportunistic and follows the same claim-state precondition
as the suitability footer.

## Upstream-candidate marker

A locally authored issue may additionally carry a hidden
**upstream-candidate marker** recording that its root cause was judged
to be a defect in an `idd-template`-sourced instruction, doc, or
helper itself, not in the current repository. See
[Upstream-candidate escalation](https://github.com/kurone-kito/idd-skill/blob/main/idd-template/.github/instructions/idd-overview-appendix.instructions.md#upstream-candidate-escalation)
for the qualifying criteria; this section documents only the
marker/label pair.

```text
<!-- {marker-prefix}-upstream-candidate: true -->
```

Binding rules:

- **Opt-in, gated.** Produced only when `upstreamEscalation.enabled`
  is `true` in `.github/idd/config.json`; absent or `false` means
  this marker and label are never applied.
- **Paired with a label.** Carries the GitHub label
  `status:upstream-candidate` alongside the marker;
  `audit-authored-issue.mts`'s `upstream-candidate-marker-label` check
  enforces the two agree, gated on the same
  `upstreamEscalation.enabled` toggle.
- **Authoring marker, not operational marker.** Like
  `autopilot-suitability`, it is body content and must never be added
  to `OPERATIONAL_MARKERS` or subjected to F4 minimization.
- **Local-only.** Never a cross-repository write. The marker and label
  exist entirely within the current repository; nothing is ever
  posted upstream by this workflow.

## Authoring hold and release

Issue authoring uses a two-stage contract: drafting and publishing
happen together under an authoring hold; release from that hold is the
only approval boundary.

- **Stage 1 — author-and-publish.** Once a drafted roadmap, child, or
  orphan body passes the completed-draft adversarial review (see
  [Completed-draft adversarial review](#completed-draft-adversarial-review))
  and then the mechanical `audit-authored-issue` gate (see
  [Mechanical pre-publish gate](#mechanical-pre-publish-gate)), including
  a body published into `needs-decision` or `blocked-by-human`, publish
  it directly under the configured authoring
  label (`issueAuthoring.authoringLabelName`, defaulting to
  `status:authoring`) — no separate user approval of the drafted body
  is required. The label doubles as the draft marker for the held
  issue and the claim-suppression lock that keeps Discover from
  selecting it: held issues ARE the drafts, so in-place edits, roadmap
  relationship wiring, and re-lint of already-published bodies all
  happen under that same lock (a draft carrier's body is the exception:
  it is never edited after publication). If a session is interrupted before the
  set is fully wired, leave the label in place — that keeps Discover from
  selecting the unfinished set, while its owner markers preserve the set
  identity and target membership for a later verified resume.
  A `review-needs-decision` follow-up also follows the label and
  release requirements in the narrow auto-release exception below.
- **New-issue ownership.** New-issue publication requires a
  capability-checked create-with-label operation that creates the issue with
  the authoring label atomically and carries an exact hidden publication token
  for target, anchor, set, and session. If the target runtime cannot provide
  that operation, stop before creation. That stop leaves the drafts local, so
  the second exception in [Draft carrier](#draft-carrier) applies, as it does
  to the journal stop below. The publication capability is
  `idd-publish-authoring-hold` (`node scripts/publish-authoring-hold.mjs`
  in this source repository). It publishes one issue per call and runs the
  steps below in order, from the journal check to `state=member`. The
  shape picks the issue: an orphan (the default), a draft carrier
  (`--shape carrier`), an auto-decide confirmation issue
  (`--shape confirmation`), a held roadmap shell (`--shape roadmap`, where an
  empty `## Tracks` list is valid), or one child of an existing set:

  ```sh
  node scripts/publish-authoring-hold.mjs --shape child \
    --anchor <owner>/<repo>#<number> --title <text> --body-file <path> \
    --review-result <path> --apply
  ```

  An orphan, a carrier, a confirmation issue, and a roadmap are each their
  own set anchor, so their `anchor` reuses their own opaque `target`, and
  none of them accepts `--anchor`.
  A child needs `--anchor` and exits 2 without it, before
  anything is created. The anchor must be an open issue in the same
  repository that still carries the authoring label and has no active
  claim or open linked pull request, and its trusted owner-marker log must
  replay to one open generation with no release in progress. Every marker
  of that log must follow the field rules of its mode, the first valid
  opener wins and a later opener of the same generation loses (its owner's
  markers are ignored), a completed set stays closed (a later acquisition
  under the same set ID is refused), and a resume does not end a release in
  progress. The
  child then takes the anchor's set ID and owning session, writes the
  anchor's real reference as `anchor` in its publication line, its journal
  records, and its owner marker, and generates only its own `target`,
  token, and owner token. Its journal records go to
  `issueAuthoring.journalIssue`, where the token of the anchor's own
  publication line must replay to `state=member`: trusted, unedited records
  that match the line on target, anchor, set, session, and token, in the
  order pending without an issue, pending with the issue, member, and only
  then cleanup and abandoned, with any conflicting or out-of-order record
  failing closed. That is how this command verifies the set's originating
  Stage 1 hold, so it cannot extend a set whose hold lives elsewhere. The one
  exception is a retained decision source adopted for rework, whose hold is the
  handoff's (see
  [Rework adoption of a retained decision source](#rework-adoption-of-a-retained-decision-source)).
  For `--shape child`, the anchor's hold is read from
  `issueAuthoring.journalIssue`
  and from every journal listed in `issueAuthoring.retiredJournalIssues`, the
  records merged in time order; every record this command writes still goes
  to `issueAuthoring.journalIssue`, and a hold in any other issue is refused.
  After the identity attach and before its own `acquire` marker, it appends a
  same-owner heartbeat on the anchor (or reuses a fresh matching marker
  under the coalescing rule below), waits `claim.verifySettleDelay`, and
  replays the anchor's log. After its own marker it re-reads the anchor and
  the child before `member`, so a changed anchor owner stops it. It never
  edits the anchor's body: wiring the child's number into the roadmap's
  `## Tracks` list stays a separate, reviewed edit. The command does not
  serialize concurrent calls of the owning session, so publish the children
  of a set one call at a time (preventive; no observed incident yet). For a
  draft carrier,
  the command then runs the release steps of the carrier creation-hold
  exception under "Authoring hold and release", and for a confirmation issue
  the same steps under the confirmation creation-hold exception there. It
  takes `--review-result <path>`, required for an orphan, a roadmap, and a
  child:
  a JSON object with `"completed": true`, whose optional `findings` entries
  must each be `fixed` or `rejected`. For a carrier the file is optional: its
  `completed` may be `false` (drafts marked `Review: not reviewed`), and its
  `findings`, if present, must be an array of objects and are not otherwise
  checked. A confirmation issue refuses `--review-result` (exit 2, before
  anything is read), because it records an auto-decided stop, not a reviewed
  draft. It is a dry run without `--apply`.
  It never retries, closes, or appends `cleanup` or `abandoned`: any failure
  after the create stops at a recovery hold with the record at `pending`, or
  reported as uncertain (replay the journal) when a record may have been
  posted but could not be verified. Its `retry` report field is advice to
  the operator only. A failed marker post counts as unsent
  only when `post-idd-marker`'s error envelope reports `notDispatched` or
  HTTP status 401, 404 or 422; every other failure is uncertain, and an
  uncertain pending record stops before the create.
  Before the create, generate the
  opaque `target` id and token for both markers below -- the new issue's
  own number is not yet known. `anchor` in **both** markers depends on
  the new issue's role in the set, not on a blanket "not yet known"
  rule: when this new issue is itself the set anchor, `anchor` reuses
  that same opaque `target` value (self-reference, since the anchor's
  own number is equally unknown at this point) -- the template's
  `<opaque-anchor-id>` placeholder below depicts this self-anchor case
  only. For a **non-anchor child**, `anchor` is instead the set
  anchor's **already-resolved real** `<owner>/<repo>#<number>`
  reference, not an opaque id, since the anchor already exists with a
  known number by the time a child is created. See also the CLI
  `--help` text's `authoring-owner`/`authoring-publication-intent`
  shape notes (`bin/idd-post-idd-marker.mjs --help`) for the related,
  but not identical, per-marker-type distinction those two carry. For
  `review-needs-decision`, see the narrow auto-release exception below
  for its label setup and same-call label requirements.
  Carry this exact HTML-first body line:

  ```html
  <!-- <marker-prefix>-authoring-publication: target=<opaque-target-id>; anchor=<opaque-anchor-id>; set=<opaque-set-id>; session=<opaque-session-id>; token=<opaque-publication-token> -->
  ```

  The originating Stage 1 hold uses this append-only publication-intent
  record, whose `anchor` field follows the same self-anchor/non-anchor-child
  rule above:

  ```html
  <!-- <marker-prefix>-authoring-publication-intent: target=<opaque-target-id>; anchor=<opaque-anchor-id>; set=<opaque-set-id>; session=<opaque-session-id>; token=<opaque-publication-token>; journal=<owner>/<repo>#<number>; issue=<owner>/<repo>#<number>|none; actor=<trusted-marker-actor>; state=<pending|member|cleanup|abandoned> -->
  ```

  Append the visible note below immediately after this HTML comment, joined
  by a single newline (no blank line between them, matching the
  `authoring-owner` marker's own posted shape) — this exact pairing is the
  canonical rendered template `matchCanonicalAuthoringMarkerFamily`
  (`marker-helpers.mts`) matches for the hide-on-supersede step below.
  Historical comments predating this canonical pin may use a different
  separator, note text, or no note at all (#2750); those never
  byte-exact-match the canonical template and are correctly left visible —
  expected fail-closed behavior, not retroactive cleanup:

  ```text
  _Issue-authoring publication-intent record. Do not edit or delete._
  ```

  `issue` is the returned canonical issue identity or `none`. Append
  `state=pending; issue=none` before creation, then append the returned
  identity while it remains `pending`, append `member` only after the owner
  marker is verified, and append `cleanup` before any safe-close mutation.
  Append `abandoned` only after closed/label-absent verification. On resume,
  paginate the hold log and select the latest valid record for the exact token
  tuple; missing, conflicting, or out-of-order records fail closed, while
  `pending` and `cleanup` remain recovery holds. When the set's originating
  hold is in a retired journal (a journal listed in
  `issueAuthoring.retiredJournalIssues`), paginate `issueAuthoring.journalIssue`
  and every listed retired journal, and merge the records in time order before
  selecting.

  `journal` is the durable record location. For an existing set, use the
  verified originating Stage 1 hold, or `issueAuthoring.journalIssue` when that
  hold is in a retired journal, since a retired journal takes no new records;
  for a standalone set with no existing issue or anchor, use the
  repository-level authoring journal target
  configured at `issueAuthoring.journalIssue` in `.github/idd/config.json`
  (an `owner/repo#number` reference to a pre-existing, durable, comment-only
  issue) -- an unset `issueAuthoring.journalIssue` only blocks a standalone
  set; an existing set with a verified Stage 1 hold needs no journal
  configuration at all. The one narrower reader is `publish-authoring-hold`:
  it resolves the hold as `issueAuthoring.journalIssue` for every shape, so
  it needs that setting even for a child and verifies the anchor's token
  there. For a child it also verifies the token in each journal listed in
  `issueAuthoring.retiredJournalIssues`, and it cannot extend a set whose hold
  lives in any other issue. Every write it makes still goes to
  `issueAuthoring.journalIssue`. Do not create that journal as part of the
  same set.
  If the applicable location cannot be resolved -- no verified Stage 1 hold
  for an existing set, or `issueAuthoring.journalIssue` unset or
  unverifiable for a standalone set -- stop with `blocked-by-human` before
  creating any target. On every paginated replay, require `actor` to equal
  the API author and verify that
  actor is a trusted marker login with the required write-level permission or
  configured bot/app trust. An untrusted, malformed, or conflicting
  exact-token record is not valid evidence; fail closed and retain the hold.

  Persist the preallocated target/anchor IDs, exact token, and `state=pending`
  in that journal before issuing the create. After a successful create,
  attach and verify the returned issue identities on that pending record before
  appending the owner marker. If the pre-create hold write cannot be verified,
  do not create; if the post-create identity attachment cannot be verified,
  leave the returned issue held for recovery. Transition to `member` only after
  owner-marker verification or `abandoned` only after verified safe close and
  label removal. On resume, match the exact token and persisted identities; an
  incomplete scan or state mismatch is a recovery hold. Never
  intentionally create an unlabeled issue for the Stage 1 set. If an
  allegedly atomic request unexpectedly
  returns an unlabeled issue, re-fetch its labels, body, current `claimed-by`
  state, and paginated owner-marker log before closing. If a trusted claim or
  marker from another session or set is present, do not close or overwrite
  the exposed issue; report the ownership conflict and stop. If no competing
  claim is present, apply and verify the authoring label as a safe hold before
  closing. Re-fetch the current claim and paginated owner log again after that
  recovery hold is verified and before closing. If either the hold or final
  re-read cannot be verified, leave the issue open and report the recovery
  hold. Immediately after a successfully labeled issue is
  created, append a `mode=acquire` owner marker with the current set ID and a
  new owner token. Re-fetch labels, body, and owner comments before treating
  the issue as a set member. If marker append or verification is uncertain,
  reconcile the returned comment ID and the paginated owner-marker log with
  bounded retries before closing. If a trusted marker is found, retain the
  label and recover or reopen the issue as a set member; otherwise leave the
  label in place, re-fetch labels, body, current `claimed-by` state, and the
  paginated owner-marker log again. If the final read proves no competing claim
  or owner marker, append `state=cleanup` before closing the issue or removing
  its authoring label. Re-fetch and verify closed/label-absent state, then
  append `state=abandoned`; if any disposition or cleanup read is uncertain,
  retain `state=cleanup`, leave the issue held, and report the recovery hold.
- **Fast path: `|set|==1` self-anchor Stage 1 acquire (observed
  2026-09-21, kurone-kito/dotfiles#465 via gist round 27;
  kurone-kito/idd-skill#3164).** Creating a standalone issue that is
  its own anchor -- no parent roadmap, no other target in the set --
  walks the exact same general-case sequence above, collapsed onto the
  one target/anchor identity: generate one opaque `target` id, one
  opaque set ID (a new standalone set has no prior set ID to reuse,
  so this is a fresh generation, not a reuse), and one publication
  token before the create (the new issue's own number is not yet
  known) -- both the `authoring-publication` and
  `authoring-publication-intent` marker shapes require `set` as a
  field from their first post, so the set ID must exist before that
  first post, the same as `target` and the token; set `anchor` to
  that same `target` value (self-reference, per the self-anchor rule
  above) instead of a resolved `<owner>/<repo>#<number>`; resolve
  `journal` to `issueAuthoring.journalIssue` from
  `.github/idd/config.json`, since a standalone set has no
  originating Stage 1 hold to reuse; append the publication-intent
  record, carrying that same set ID, with `state=pending; issue=none`
  before issuing the create; run the capability-checked
  create-with-label call; attach and verify the returned issue
  identity on that still-`pending` record; append the `mode=acquire`
  owner marker, reusing that same set ID (never a second, different
  one) and a new opaque owner token (`supersedes=none`); wait
  `claim.verifySettleDelay` and replay the full paginated owner-marker
  log to confirm the winning marker, then re-fetch labels, body, and
  owner comments before treating the issue as a set member, and
  re-fetch its active `claimed-by` claim and open-PR state -- if
  execution began during acquisition, stop without editing and leave
  the verified hold for explicit recovery; only then append
  `state=member` to the publication-intent record. The
  anchor-heartbeat-before-each-child-acquisition gate described
  elsewhere in this section has no child to gate here, so that step is
  inapplicable rather than skipped: the set has exactly one target, and
  it is the anchor. Every general-case safety requirement -- the
  atomic create-with-label-or-stop rule, the trusted-marker-actor and
  permission check, the direct HTTP JSON `POST` requirement, and
  fail-closed handling of an unverifiable pre- or post-create read --
  still applies unchanged; this callout only spares a reader tracing
  the general non-anchor-child branch (an already-resolved real anchor
  reference, the anchor-heartbeat-before-each-child gate) to confirm it
  does not apply here. Pairs with the Stage 2 release fast path below.
  A `review-needs-decision` standalone issue uses the same label setup
  and same-call label rule described in the narrow exception below.
- An atomically labeled publication is not set membership until its owner
  marker is verified. Persist each returned target identity in the durable
  originating Stage 1 hold before appending the marker; when that hold is in a
  retired journal, persist it in `issueAuthoring.journalIssue` instead, the
  only journal that takes new records. On resume, reconcile recorded
  identities and only issues carrying this set's exact publication token; an
  incomplete scan or unmarked match is a recovery hold, so never
  infer membership or completion from the shared label alone. If the final
  safe-close read proves no competing claim or marker, append `state=cleanup`
  before closing the issue or removing its authoring label. Re-fetch and verify
  closed/label-absent state, then append `state=abandoned`; otherwise leave the
  identity and label held for recovery.
- **Per-target ownership.** The configured label is a shared
  claim-suppression lock, not a session owner token. Before editing an
  existing issue or roadmap, fetch a fresh snapshot and resolve its complete
  claim state, including trusted forced-handoff successors and activation-nonce
  winners, plus its active `claimed-by` and open-PR state. A trusted
  forced-handoff successor is active even without a new `claimed-by`; any
  active execution is a conflict, so do not establish the authoring hold.
  Apply the label if it is absent, then append a
  hidden owner comment with the resolved marker prefix:

  ```html
  <!-- <marker-prefix>-authoring-owner: target=<owner>/<repo>#<number>; anchor=<owner>/<repo>#<number>; mode=acquire|resume|bootstrap|heartbeat|release|release-guard|release-complete; owner=<opaque-owner-token>; set=<opaque-set-id>; session=<opaque-session-id>; body-sha256=<64-lowercase-hex|none>; snapshot-sha256=<64-lowercase-hex|none>; supersedes=<opaque-owner-token|none> -->
  ```

  _Issue-authoring ownership marker. Do not edit or delete._

  Join the HTML comment and the visible note above by a single newline (no
  blank line between them) -- this exact pairing, for any `mode`, is the
  canonical rendered template `matchCanonicalAuthoringMarkerFamily`
  (`marker-helpers.mts`) matches for the hide-on-supersede step below.
  Historical comments predating this canonical pin may use a blank-line
  separator instead (#2750); those never byte-exact-match the canonical
  template and are correctly left visible -- expected fail-closed behavior,
  not retroactive cleanup.

  The companion uses the same `body-sha256` and `snapshot-sha256` fields as the
  portable owner protocol. Target markers hash the exact UTF-8 body from the
  fresh read immediately before posting; anchor-only `release-guard` uses
  `body-sha256=none`, while anchor-only `release-complete` carries the required
  canonical set snapshot digest. Persist the per-target body digests and
  snapshot inputs in the originating hold and re-fetch/recompute them before
  accepting completion. For `snapshot-sha256`, compute the SHA-256 digest over
  the UTF-8 bytes of the whole target set's
  `<owner>/<repo>#<number>:<body-sha256>` lines. Normalize each `<owner>` and
  `<repo>` component with
  `NFC(Unicode-default-lowercase(NFC(component)))`, join them with `/`, and
  serialize each line with that normalized identity. Sort by the identity's
  unsigned UTF-8 byte sequence (shorter equal prefixes first), then issue
  number ascending, and join with a single `\n` and no trailing newline. New
  markers missing these fields are not valid for a new generation; legacy
  markers are migration input only. A legacy marker cannot prove completion
  until its target body and required snapshot are re-fetched and recomputed
  with the canonical algorithm. For this migration check, that algorithm is
  the SHA-256 digest of the UTF-8 bytes of
  `<owner>/<repo>#<number>:<body-sha256>` lines after normalizing each
  owner/repository component with
  `NFC(Unicode-default-lowercase(NFC(component)))`, joining the normalized
  components with `/`, sorting by unsigned UTF-8 identity bytes (shorter
  equal prefixes first) and then issue number ascending, joining with one
  `\n`, and omitting a trailing newline. When the stored snapshot digest
  matches that recomputation, the current verification may accept it.
  Missing, mismatched, or otherwise unverifiable evidence fails closed.
  This legacy-marker behavior is preventive; no observed incident yet.

  Append this HTML-first body with a direct JSON `POST` to the issue-comments
  endpoint; do not rely on `gh issue comment` or `gh api -f body=` for the
  owner marker. Verify the returned comment ID and body after posting, then
  re-fetch the target's active claim and open-PR state again. If execution
  began during acquisition, stop without editing and leave the verified hold
  for explicit recovery.

  Owner tokens are per target: never compare a child target's `owner` value
  literally with the anchor's `owner` value. Every owner-marker log read for a
  target or anchor must use paginated issue-comment retrieval (for example,
  `gh api --paginate` or an API equivalent) and deterministic GitHub comment
  order (`created_at`, then comment ID); never rely on a single API page.

  Resolve the set anchor before appending any target marker. `anchor` records
  the canonical owner/repository/issue identity of that anchor; the anchor's
  own marker uses its `target` as the `anchor`, and every other marker in the
  set repeats the same value. A missing or mismatching `anchor` makes a
  marker invalid for set membership, resume, or release. A legacy marker
  without an anchor cannot resume a multi-target set; when no parent roadmap
  identifies the anchor, stop and bootstrap a fresh explicitly designated
  anchor instead of choosing a different lead implicitly.

  Only a trusted target-repository marker actor makes a marker valid: the
  current authenticated actor after posting and verifying it **and** passing
  a Write/Maintain/Admin permission check, a configured trusted bot or app,
  or an explicitly enabled Write/Maintain/Admin collaborator. Comment-only
  access is insufficient. If permission cannot be verified and no explicit
  bot/app trust applies, ignore and report the marker; syntax alone never
  grants ownership. For `acquire`, `bootstrap`, and `resume`, `owner` is a
  newly generated opaque per-target owner token; `supersedes=none` for
  `acquire` and `bootstrap`, while `resume` names the prior owner token.
  For any owner marker needed by a later session, the author's trust must also
  be re-evaluable from durable policy: `trustedMarkerActors`, a configured
  trusted bot or app, or an explicitly enabled collaborator whose permission
  can be re-read. The current-session actor path is provisional and cannot
  make a historical marker trusted by itself. Without a durable trust source,
  leave the label and hold in place and report recovery; do not treat the
  marker as set membership or ownership evidence.
  For `release`, retain the current owner token in `owner` and set
  `supersedes` to that same current owner token; `supersedes=none` is invalid
  for a release marker. For `heartbeat`, retain the current owner, set, and
  anchor, set `supersedes` to that same owner token, and do not open or close
  a generation; it only renews the current owner's freshness.
  `release-guard` is valid only on the set anchor. It retains the anchor's
  current owner, set, anchor, and session, and sets `supersedes` to that owner
  token. Append and reconcile it after release-marker preflight but before the
  first label removal. It is the Discover-visible guard for a provisional set
  release: it does not close any generation, and it remains active until the
  anchor's durable `release-complete` marker is reconciled.
  `release-complete` is valid only on the set anchor. It retains the
  anchor's current owner, set, anchor, and session, and sets `supersedes`
  to that owner token. Append and verify it only after every target's
  release marker and label removal has been verified. It is the durable
  terminal event for the set: a later reapplication of the authoring label
  must start a fresh set generation rather than resuming the completed set.
  Within an open generation, the first valid acquisition, bootstrap, or
  resume marker by GitHub comment order wins. A
  `resume` marker opens a new generation only for the exact interrupted set
  and matching prior owner token. A `release` marker must match the current
  owner and set, but remains provisional while its set release is in
  progress; an individual label removal never closes that target's
  generation. During the owning set's own Stage 2 (observed 2026-09-09,
  kurone-kito/idd-skill#2791), the heartbeat renewal and the pre-removal
  ownership recheck must treat that set's provisional `mode=release`
  markers and the anchor's `mode=release-guard` as the expected state
  rather than as a competing generation; the acquisition-time rule that
  a target carrying a release marker cannot be re-acquired until that
  release's `release-complete` is found applies to a later session's
  fresh acquisition of the child, not to the releasing set's own
  rechecks or to a resume of the exact interrupted set, which stays
  the established recovery path when `release-complete` is missing;
  the releasing set's own rechecks never change the current winner,
  unlike a valid resume marker for that exact set, which does. Only
  after a fresh re-read verifies every target's release
  marker and label removal and the anchor's `release-complete` marker does
  the set-level release close all target generations, after which a later
  `acquire` starts a new generation. The
  active generation's freshness is the GitHub `created_at`
  of its latest trusted acquisition, bootstrap, resume, or heartbeat marker; a
  resume marker refreshes that clock, and the label event alone never
  supersedes a fresh owner marker. The current generation's winner owns the
  target; any other session must stop without editing and leave the label in
  place. Owner
  comments are append-only and must not be edited or deleted.
- For a new Stage 1 set, generate one opaque set ID and reuse it in every owner
  marker for that set. When resuming an interrupted set, recover and verify
  its persisted set ID from the exact trusted owner markers and reuse it
  instead of generating a replacement. Persist the resolved anchor identity in
  every marker as well. Before resuming, enumerate the anchor's `## Tracks`
  and a repository-wide paginated issue-comment scan scoped to trusted owner
  markers whose exact `anchor` and `set` match; merge the results by comment
  order and block if enumeration is incomplete. These append-only comments
  are the durable set, anchor, and target membership record; a resume may
  include only targets whose valid markers identify that exact set and anchor.
  Never infer set membership or the anchor from the shared label alone.
- A non-anchor target cannot prove that its previous set finished from its
  local owner-marker log alone. Before accepting a fresh `mode=acquire` for a
  child whose prior generation has a `mode=release` or
  `mode=release-guard` marker, follow its exact persisted `anchor` identity
  and fetch that anchor's paginated owner-marker log. Require a trusted
  `mode=release-complete` marker for the exact anchor/set/session generation
  represented by the child's current release marker, including the current
  anchor owner for that release generation; never accept an older or newer
  set's completion. Owner tokens are per target, so do not compare the child
  owner token literally with the anchor owner token. If the completion marker
  is absent, malformed, or cannot be fetched conclusively, treat the prior
  release as interrupted: do not acquire the child as a new set, and instead
  resume that exact set or leave its hold in place. A child log, an absent
  label, or a session-local read is never completion evidence. Once the
  anchor completion is reconciled, the old set is closed and a new acquisition
  may start a new generation.
- Acquire one set anchor before acquiring any other target: when the set has
  a parent roadmap, first publish a valid roadmap shell under the authoring
  hold, with all required roadmap headings/markers and an empty `## Tracks`
  list allowed only until child issue numbers exist; then acquire and verify
  that roadmap as the set anchor. Only after that anchor is verified may the
  session publish and acquire child targets, and it must wire their real
  numbers into `## Tracks` before release. When no parent roadmap exists, use
  the designated lead target as the anchor. The anchor winner serializes
  acquisition for the whole set; no session may publish or acquire children
  independently. Before each child acquisition or resume, append and verify
  a same-owner heartbeat on the anchor (or reuse one per the coalesce rule
  below), re-fetch the anchor's paginated log, and require its current owner
  token, set, anchor, and session. Append the child marker only after that
  validation, then immediately re-fetch both anchor and child and require the
  same anchor ownership; if either read changes, leave the child hold in
  place and stop rather than forming a split set. If any target cannot be
  acquired under that anchor, stop all body and relationship edits, leave
  labels and append-only markers in place, and require an exact verified
  resume of that set rather than allowing a split ownership set.
  After each `acquire`/`resume`/`bootstrap` marker POST, wait the configured
  `claim.verifySettleDelay`, replay the full paginated log, and choose the
  winner by deterministic comment order; an immediate local read never
  authorizes edits. Apply the same settle delay and full paginated replay after
  every heartbeat before it authorizes an edit or label removal.
- **Heartbeat coalescing (`issueAuthoring.heartbeatCoalesceWindow`,
  default `PT2M`, #2768).** Before appending any heartbeat at the three
  sites in this section (the anchor heartbeat above, "Renew before every
  edit" below, and Stage 2's pre-label-removal heartbeat below), first
  replay the target's paginated owner-marker log. Reuse the latest
  trusted marker instead of appending a new one when **all four** hold:
  it is for the same owner, set, and session; its `mode` is `acquire`,
  `bootstrap`, `resume`, or `heartbeat`; its GitHub `created_at` is
  younger than the configured window; and its `body-sha256` equals the
  digest of the body just fetched. Re-fetch and verify the reused marker
  exactly as a freshly posted one would be — only the redundant POST is
  skipped, never the replay or ownership verification. Any other case —
  an older marker, a different owner/set/session, a mode outside that
  list, a changed body digest, or the marker cannot be found
  conclusively — keeps today's append-and-verify path. This window never
  applies to `acquire`, `bootstrap`, `resume`, `release`,
  `release-guard`, or `release-complete` markers; only a `heartbeat`
  append may be skipped.
- **Hide superseded owner/publication-intent markers.** Opportunistic:
  see the mandatory Stage 2 sweep below for the mechanism this contract
  actually relies on. Measured 2026-09-11 across 22 issues published
  after this per-post step first shipped (#2750/#2821): of 95
  expected-hideable `authoring-owner`/`authoring-publication-intent`
  comments, only 3 (about 3%) were actually minimized (#2896). Following
  this step in the moment is correct and still worth doing when
  convenient -- every comment it hides is one the Stage 2 sweep below
  does not have to -- but it is not something this contract can depend
  on by itself: a step invoked 3-9+ times per issue, buried mid-protocol
  with no mechanical enforcement, is too easy to skip under load. Once a
  fresh `authoring-owner` marker (any `mode`, including the first,
  generation-opening `acquire`/`bootstrap`) or `authoring-publication-intent`
  record (any `state`) has been posted and its own POST and re-fetch/verify
  above have both succeeded -- never before, and never interleaved with
  posting -- scan that same target's prior comments (the target issue for
  `authoring-owner`; the journal issue named in the record's own `journal`
  field for `authoring-publication-intent`, which naturally also fetches
  other authoring sets' records on that shared journal -- intentional,
  since the journal read path is the same paginated scan either way, but
  the continuity-chain-identity restriction below means only the
  just-posted record's own target (and, for
  `authoring-publication-intent`, its own token too) is ever eligible for
  minimization, never a different set's) and minimize (classifier
  `OUTDATED`) every prior
  comment from a trusted marker actor whose body is a byte-exact match of the
  canonical rendered template for the same marker family AND shares the
  just-posted record's own continuity-chain identity (`target=` alone for
  `authoring-owner`; `target=`+`token=` together for
  `authoring-publication-intent`) -- on the journal-hosted
  `authoring-publication-intent` family this excludes a different target's
  record on the same shared journal, and a same-target record under a
  different token, even though both byte-exact-match the family template;
  this matches the mandatory Stage 2 sweep's own fixed classifier
  (`classifyAuthoringMarkerFamily` in `marker-helpers.mts`) so the two
  procedures never disagree about which prior record is eligible.
  `matchCanonicalAuthoringMarkerFamily` (`marker-helpers.mts`, re-exported by
  `protocol-helpers.mts`) implements the byte-exact-template half of that
  check: it parses the candidate, re-renders the parsed fields with
  `renderAuthoringOwnerMarker` / `renderAuthoringPublicationIntentMarker`,
  and requires the result to equal the candidate's body exactly. A
  candidate that deviates from the template in any way -- reordered or
  extra fields, altered spacing, trailing content, a different visible
  note -- is never minimized; leave it visible rather than guessing.
  Apply the continuity-chain-identity half directly: parse each
  byte-exact candidate the same way (`parseAuthoringOwnerComment` /
  `parseAuthoringPublicationIntentComment`) and compare its `target=`
  field (plus `token=` for `authoring-publication-intent`) against the
  just-posted record's own fields -- the identical field comparison
  `classifyAuthoringMarkerFamily`'s own (module-private)
  `resolveAuthoringMarkerIdentity` performs internally for the Stage 2
  sweep. Skip the just-posted comment itself and any candidate whose
  `isMinimized` is already `true` (idempotent; the minimize helper's own
  probe already enforces this).

  Convert each eligible candidate's REST comment id to its GraphQL node id
  (the paginated comment list already carries it as `node_id` -- no extra
  fetch needed) and call the existing minimize helper -- reuse it rather
  than reimplementing the mutation:

  ```sh
  node scripts/minimize-superseded-markers.mjs --subject-ids <id1,id2,...> \
    --classifier OUTDATED --trusted-marker-logins <trusted-login-1,...> \
    --apply
  ```

  Or, for npx/package-manager profiles, the equivalent
  `idd-minimize-superseded-markers` command.

  **Best-effort, never blocking.** A permission error, an unreadable
  comment list, or an unavailable helper runtime (`instructions-only`
  profile, or Node.js absent) skips this step silently and continues the
  normal marker-posting flow unmodified -- this must never retry-loop or
  fail the authoring flow. Mirrors `docs/idd-comment-minimization.md`'s
  framing: this is UI cleanup only and never replaces the append-only
  audit trail.

  **Scope.** In scope: `authoring-owner` and `authoring-publication-intent`
  only. Out of scope: `authoring-publication` -- a body-line token embedded
  in the newly created issue's own body at creation time, not a comment, so
  there is nothing to minimize -- and every marker family already covered
  by the post-merge F4 cleanup driver (for example `claimed-by`,
  `review-watermark`, `advisory-wait`; see `docs/idd-comment-minimization.md`).
  Do not add `authoring-owner`, `authoring-publication-intent`, or
  `authoring-publication` to `OPERATIONAL_MARKERS`, and do not fold this
  step or the Stage 2 sweep below into the F4 driver: minimization for
  this marker family stays a separate, earlier-lifecycle behavior owned
  by the issue-authoring protocol itself, not the post-merge cleanup
  driver -- whether triggered opportunistically here or mandatorily at
  Stage 2 release.
- **Conflict check before every edit.** Immediately before each body or
  roadmap relationship update, re-fetch both the target and the set anchor
  (the same fresh snapshot serves both roles when the target is the anchor).
  Re-read the target's active `claimed-by` and open-PR state as well; any
  active execution is a conflict, even when the body and label are unchanged.
  Require each target's expected owner token independently, plus the same set,
  anchor, and owning session, and require the expected body/label snapshot on
  the edited target to remain unchanged. An unexpected change, competing owner,
  malformed owner marker, or inability to prove a unique owner on either target
  is a conflict: do not overwrite the target, leave the authoring label in
  place, and record a safe alternative.
  Prefer an atomic acquisition helper when the target runtime provides one;
  otherwise this append-only conflict check is mandatory, including for
  `instructions-only` installs.
- **Renew before every edit.** After that conflict check and immediately
  before the body or relationship mutation, append and verify a trusted
  `mode=heartbeat` marker for the set anchor first (or reuse one per the
  heartbeat-coalescing rule above), then re-fetch and verify its current
  owner, set, anchor, and session. Only after the anchor renewal
  succeeds, append and verify the edited target's heartbeat when it is a
  distinct target (reuse applies here too), then re-fetch both and require
  each target's expected owner token independently, plus the same set,
  anchor, owning session, and expected target snapshot. If either
  heartbeat cannot be posted/reused or verified, or a newer owner appears,
  stop without editing. A heartbeat never starts a new generation and
  never authorizes release.
- A target already held by another set is unavailable. A later session may
  resume only when the invocation identifies the exact interrupted set and
  the hold is past `issueAuthoring.authoringStaleAge`; append a
  `mode=resume` owner marker with a new owner token and `supersedes` value
  matching the prior owner token before repeating the acquisition check. For
  a stale held target with no valid owner marker, append a trusted
  `mode=bootstrap` marker with the current set ID, a new owner token, and
  `supersedes=none`; this starts a new generation and is not evidence of any
  prior set membership. The first valid bootstrap marker wins. Staleness
  alone never authorizes takeover: use the latest trusted generation marker's
  GitHub `created_at` for marked targets, and the label event only for
  legacy-unowned bootstrap. A competing active marker still stops the
  session.
- **Stage 2 — release.** Before removing the authoring label, run a
  release checklist: every child issue is referenced from its parent
  roadmap's `## Tracks` list; no unsubstituted placeholder remains in
  any published body; the `audit-authored-issue` linter (or its manual
  fallback) is green on every published body in the set; and every `decision`
  ID listed under `## Auto-decided choice` in a published body has a counting
  record, in any state (the item fails while that read is unreadable). Keep
  the authoring label in place until the checklist passes and the user
  explicitly requests release from the authoring hold, except for the narrow auto-release
  exceptions below. Keep the set anchor held until every other
  target's label removal is verified, and remove the anchor label last. Every
  label removal in this release, the anchor label included, and every restore
  that follows uses `gh issue edit <number> --remove-label "<authoring label>"`
  or `gh issue edit <number> --add-label "<authoring label>"`, with `--repo
  <owner>/<repo>` outside the repository. The IDD template's opt-in Claude Code
  baseline denies the `gh api -X DELETE` spelling and does not allowlist `gh
  api`, so that spelling is not used (observed on issue #3841, 2026-10-08; see
  issue #3898). For
  every target, first re-fetch owner comments during release-marker preflight.
  **Mandatory release-time hide-on-supersede sweep (#2896, #2935).** At
  this same point -- before the reuse-or-append decision below, so a
  retried or resumed release (which reuses an existing `release` marker
  and never appends a new one) still runs the sweep every time this
  preflight step is reached -- run the single fetch-driven sweep command
  against the target issue and every journal named in this session's own
  records (`issueAuthoring.journalIssue`, and each retired journal listed in
  `issueAuthoring.retiredJournalIssues`):

  ```sh
  node scripts/sweep-authoring-markers.mjs --issue <target-issue-number> \
    --issue <journal-issue-number> \
    --issue <retired-journal-owner/repo#number> \
    --marker-prefix <resolved-target-prefix> \
    --trusted-marker-logins <trusted-login-1,...> \
    --deadline-ms 300000 --apply || true
  ```

  For each listed retired journal, add one `--issue <retired-journal>` to the
  same invocation; the same flags apply to every `--issue`, and a retired
  journal is swept like the current one.

  The trailing `|| true` keeps this step's own non-zero exit (a fetch or
  mutation failure) from aborting an automated `set -e` release script:
  the sweep's exit code exists for a caller that wants to check its
  outcome directly, not to make this attempted-not-blocking step itself
  block release when run inline (#2935 review, round 5, Copilot) --
  read the sweep's own JSON/table report, not its exit status, to see
  whether anything needs a human look.

  The journal setting can itself name a **different** repository (a
  full `owner/repo#number` reference); when it does, pass that shape to
  `--issue` instead of a bare number -- that one `--issue` is fetched
  from its own repository while every bare-number `--issue` in the same
  invocation still uses the current repository (or `--owner`/`--repo`,
  given together or not at all). Or, for
  npx/package-manager profiles, the equivalent
  `idd-sweep-authoring-markers` command. One invocation performs the
  whole sweep that used to be an ~8-step manual procedure (#2935): it
  fetches each `--issue`'s comments via GraphQL (selecting `isMinimized`
  directly -- REST's issue-comments endpoint never carries that field,
  so this command never falls back to REST), classifies every comment
  with `matchCanonicalAuthoringMarkerFamily` (`marker-helpers.mts`,
  unchanged), determines "newest" only among **trusted-actor** matches
  sharing the same continuity-chain identity within each family
  (`target=` for `authoring-owner`; `target=`+`token=` together for
  `authoring-publication-intent`) -- #3167: a different target's later
  match, even under the same family and `set=`, is never treated as
  superseding this one; #2896 review, Codex -- an untrusted actor's
  later byte-exact comment must never be
  mistaken for the live marker to keep,
  since `minimize-superseded-markers.mjs` itself refuses to minimize any
  comment outside `--trusted-marker-logins` regardless of this
  selection, so wrongly treating the untrusted comment as newest would
  instead select the legitimate trusted marker for minimization --
  exactly backwards; mirrors `checkAuthoringMarkerMinimizationBacklog`'s
  own audit-side rule -- the two share one implementation,
  `classifyAuthoringMarkerFamily` in `marker-helpers.mts`, so they cannot
  drift), excludes any candidate already `isMinimized: true`, and
  minimizes (classifier `OUTDATED`) every remaining eligible candidate in
  one mutation pass -- reusing `minimize-superseded-markers.mjs`'s own
  `runMinimize` rather than reimplementing the mutation. `--deadline-ms`
  bounds the WHOLE invocation (every `--issue`'s own GraphQL pagination
  plus the final minimize pass, for example `--deadline-ms 300000` --
  five minutes), guarding against the same degraded-GitHub-API risk a
  large, long-lived shared journal's full history would otherwise pose.

  Attempt this once per target here, and once more on the anchor
  immediately before the release-complete preflight below; this is the
  sweep the contract depends on, but "mandatory" means **attempted**, not
  blocking -- a failed invocation (permission error, an unreadable
  comment list, or an unavailable helper runtime) skips silently and
  never stops release, matching the opportunistic step's own best-effort
  framing. See the **Closing sweep** bullet below for the third sweep
  point this preflight sweep alone does not cover, and for the explicit
  `authoring-marker-minimization-backlog` invocation that makes each
  sweep attempt's outcome a visible, countable signal instead of silence.
  If a valid current-owner/set `mode=release` marker already exists, reuse the
  earliest matching GitHub comment ID; otherwise append one with `supersedes`
  equal to the current owner token, re-fetch to verify it, and record its
  comment ID. Complete that preflight for the whole set before removing any
  label. A retry of an open generation must reuse the recorded or earliest
  matching marker and never append an indistinguishable duplicate. Then, before
  removing any label, append or reuse the anchor-only `mode=release-guard`
  marker and re-fetch the anchor's paginated owner-marker log with bounded
  retries, requiring the exact current owner, set, anchor, session, and marker
  body. If that guard is not found conclusively, leave all labels in place and
  stop. The guard suppresses Discover for the whole set during the provisional
  label-removal window; it does not close the set. When this release is
  proceeding under the narrow defer-source auto-release
  exception below (a draft carrier or a confirmation issue follows the
  sole-member check of its own creation-hold exception instead) instead of an
  explicit human
  release request, also verify here -- immediately before the first label
  removal below, whether that removal is a non-anchor target's or the
  anchor's own --
  that the marked target is the sole member of its authoring set: it
  carries no `<marker-prefix>-roadmap-id` marker (never a roadmap
  anchor), and the read-only `authoring-set-members` helper reports
  that this target is the only issue whose trusted `authoring-owner`
  marker carries that exact `set`
  (`node scripts/authoring-set-members.mjs --set <id> --issue <target>`,
  the bounded window that starts at the target's own first trusted marker
  for the set). A zero exit whose JSON has `soleMember: true`, `issues` equal
  to that one target, and no `skippedMarkers` entry with
  `namesRequestedSet: true` is the only
  passing result (an edited entry's flag reflects only the comment's
  current text). A `requested-set` entry on the target itself is that
  target's own hidden marker, which the sweep routinely leaves behind, so
  it does not block; one on any other issue already changes `issues` or
  fails the scan. The helper exits non-zero when
  enumeration does not finish, including a search response with
  `incomplete_results` or an index-lag window that does not finish.
  The candidate search is the owner-marker token, so an edited marker
  that dropped the set is still fetched and fails closed. An
  unparseable trusted comment that still carries the token fails
  closed too. A trusted marker whose target names a different
  issue than the comment's host fails closed as well. Each such reason
  ends with a pointer to how a maintainer clears the comment:
  `docs/idd-comment-minimization.md#clearing-a-comment-that-blocks-the-scan`.
  **Exception:** a trusted owner marker that GitHub has minimized
  with `minimizedReason: outdated` (case-insensitive) is not counted
  as a member, because it cannot prove current membership. When it is
  the set's only marker on its own issue, the helper fails closed
  instead, naming that issue and comment. `skippedMarkers` lists each
  skipped marker that could bear on the requested set, and
  `skippedElsewhere` counts the markers of other sets. An edited,
  unparseable or mistargeted skipped marker never fails the scan, but
  its entry records whether it names the requested set
  (`namesRequestedSet`). Any other result is inconclusive and blocks
  this exception the same way. A sibling's marker lives on the
  sibling's own issue and never appears in the marked target's own
  comment log. If either condition fails, or the helper cannot
  finish, the exception does not authorize removing any label for
  this release; fall back to the ordinary explicit human
  release-request precondition for the whole set instead. Then,
  immediately before each label removal, append and verify the set anchor's
  `mode=heartbeat` first (or reuse one per the heartbeat-coalescing rule
  above), re-fetching it and requiring its current owner, set, anchor, and
  session. Only after that succeeds, append and verify the target
  heartbeat when it is distinct (one marker serves both roles when they
  coincide; reuse applies here too), then re-fetch both and require each
  target's expected owner token independently, plus the shared
  set/anchor/session, recorded release-marker comment, and expected
  label/body snapshot. Remove non-anchor labels one
  target at a time and re-fetch each result. After the final anchor label
  removal is verified, re-fetch every target and verify its current release
  marker, absent label, and expected body snapshot; any drift leaves the set
  open and prevents completion. Immediately before the release-complete
  reuse-or-append decision below, repeat the same mandatory sweep once
  more -- the same `sweep-authoring-markers.mjs` command above, now
  scoped to `--issue <anchor-issue-number> --issue <journal-issue-number>`
  plus one `--issue` for each listed retired journal -- covering the anchor's
  own owner-marker log and each journal's publication-intent log --
  idempotent with every earlier target's own
  sweep above, since a comment either was already minimized or was not
  yet the newest for its own continuity-chain identity within the family
  either way. Then
  reuse the earliest
  valid current-owner/set/session `mode=release-complete`
  marker on the anchor, or append one and record its returned comment ID.
  Re-fetch that ID and the anchor's paginated owner-marker log with bounded
  retries, requiring the exact current owner, set, anchor, session, and marker
  body. Treat a successful POST or a verification timeout as inconclusive until
  this reconciliation finishes: if the trusted marker is found, keep the
  labels absent and close the set; if a complete fresh read conclusively proves
  that no trusted marker was appended, reapply the authoring label to every
  target and leave the set generations open; if reads remain inconclusive,
  keep the release guard and current labels/state in place, leave the set held,
  and record a recovery hold. Never infer marker absence or roll back from a
  verification timeout. Treat every release marker, heartbeat, label removal,
  and completion marker as provisional: no target generation closes until every
  target's
  release marker and label removal are verified and the durable completion
  marker is reconciled, at which point the set-level release closes all target
  generations together. If any later removal or verification fails, re-fetch
  every target
  already processed, retrying a failed post-removal read with a bounded fresh
  read, restore its authoring label while the current owner/set still matches,
  and verify the restored set state; leave every target generation open and
  stop. If restoration cannot be completed or a newer owner has appeared,
  record a set-level recovery hold and never claim a partial release. An
  explicit request is the default for Stage 2 release. This bundle permits a
  hold to be removed without that request only under the narrow exceptions
  immediately below: the marker-scoped defer-source, carrier creation-hold,
  and confirmation creation-hold exceptions, and the policy-enabled standing
  release approval for a single self-anchor target.
- **Fast path: `|set|==1` self-anchor Stage 2 release (observed
  2026-09-21, kurone-kito/dotfiles#465 via gist round 27;
  kurone-kito/idd-skill#3164).** A genuine standalone set -- exactly
  one target, that target is its own anchor, no parent roadmap, and no
  sibling child anywhere in the set -- walks the exact same
  general-case sequence above with no step skipped or weakened; it
  only collapses onto a single issue instead of needing to be traced
  through the general N-target prose (the non-anchor-labels-one-at-a-time
  loop, the "when it is distinct" branch for a target heartbeat). The
  reduced sequence, in order: (1) release-marker preflight -- re-fetch
  owner comments, then run the mandatory sweep against that one issue
  `journalIssue`, and every listed retired journal, **before** the
  reuse-or-append decision (a
  retried or resumed release still re-runs it), then reuse or append
  the sole target/anchor's own `mode=release` marker and verify it;
  (2) the anchor-only `mode=release-guard` marker on the same issue,
  verified against its paginated owner-marker log; (3) immediately before the
  label removal, run the preconditions for the selected release path. An
  ordinary human-gated release skips these additional checks and goes straight
  to step (4), since the human request already vouches for the set's scope.
  A defer-source release must pass both of its own preconditions: first,
  verify that this sole target really is the sole member of its authoring set
  -- it carries no `<marker-prefix>-roadmap-id` marker, and
  `node scripts/authoring-set-members.mjs --set <id> --issue <target>`, the
  bounded window that starts at the target's own first trusted marker for the
  set, reports `soleMember: true` with `issues` equal to this one target and no
  `skippedMarkers` entry with `namesRequestedSet: true` (a `requested-set`
  entry on the target itself does not block); that helper is exactly the
  mechanical proof this fast path's own `|set|==1` premise rests on, so
  skipping it here would be a genuine weakening, not a condensation, and a
  non-zero exit (including `incomplete_results`, an unfinished index-lag
  window, or an edited marker the token search still fetched) is
  inconclusive; second, run its own provenance check -- the target's body
  must still carry the exact defined defer-source marker from Stage 1
  publication, and a freshly recomputed body-sha256 must match that same
  target's `mode=acquire` owner marker's recorded `body-sha256` -- neither
  check is optional, and this fast path adds no shortcut through either one.
  If either check fails or cannot be completed, fall back to the ordinary
  human-release-request precondition. For a standing release, check all five
  conditions in its own bullet at this same point; a failed or inconclusive
  condition leaves the target held for an explicit request. A draft carrier
  or confirmation issue uses its own creation-hold bullet's preconditions
  instead of these. (4) immediately before
  the single label removal, reuse or append the anchor's
  `mode=heartbeat` marker (reuse allowed per the heartbeat-coalescing
  rule above) -- already the only heartbeat needed, per "one marker
  serves both roles when they coincide" above, since target and anchor
  are the same issue -- wait `claim.verifySettleDelay`, replay the full
  paginated log, and require the expected owner token, the shared set,
  anchor, and session, the recorded release-marker comment, and the
  expected label/body snapshot before the removal itself; (5) removing
  that one authoring label with `gh issue edit <number> --remove-label
  "<authoring label>"` (the release bullet above gives the reason) and
  re-fetching to verify the release marker, absent label, and expected body
  snapshot; (6) the mandatory sweep again, against
  the same issue, `journalIssue`, and every listed retired journal, before the
  release-complete reuse-or-append decision; (7) the anchor-only
  `mode=release-complete` marker, verified via bounded-retry paginated
  re-fetch; (8) the
  closing sweep below. Every general-case safety requirement still
  applies unchanged: paginated owner-marker log reads with bounded
  retries, the trusted-marker-actor and Write/Maintain/Admin
  permission check, the direct HTTP JSON `POST` requirement (never `gh
  issue comment` or `gh api -f body=`), the `claim.verifySettleDelay`
  wait plus full paginated replay before the heartbeat in step (4)
  authorizes the label removal, fail-closed handling of an
  inconclusive read, and running the
  `authoring-marker-minimization-backlog` check after each of the
  sweep attempts above to keep its outcome visible. This callout is a
  shorter path to the same guarantee, never a weaker one: it grants no
  new exemption, and release remains gated by the general approval rule or
  one of the narrow defer-source or standing-release exceptions named in
  step (3), or, for a draft carrier or confirmation issue, its creation-hold
  exception. Pairs with the Stage 1 acquire fast path above.
- **Closing sweep (after Stage 2 closes, #2896 review, Codex; #2935).**
  The two sweep points above run _before_ Stage 2's own later marker
  appends for the same generation -- the per-target `release` marker,
  the pre-label-removal heartbeat each target receives immediately
  before its own label removal, and (on the anchor) `release-guard` and
  `release-complete` itself. None of those markers exist yet when their
  target's preflight sweep runs, so the preflight sweep(s) alone can
  never clear them, and a target's Stage 2 for a given generation runs
  only once -- there is no future preflight sweep that would ever
  revisit them. Once the set-level release actually closes (the
  successful-close branch immediately above: the trusted
  `release-complete` marker is found and every label is confirmed
  absent), attempt the mandatory sweep one more time, in a single
  invocation covering every target's now-final owner-marker log (the
  anchor's included this time, not just its own) and each journal's
  publication-intent log -- one `--issue` for `issueAuthoring.journalIssue`
  and one more for each listed retired journal:

  ```sh
  node scripts/sweep-authoring-markers.mjs --issue <target-1> \
    --issue <target-2> ... --issue <anchor-issue-number> \
    --issue <journal-issue-number-or-owner/repo#number> \
    --issue <retired-journal-owner/repo#number> \
    --marker-prefix <resolved-target-prefix> \
    --trusted-marker-logins <trusted-login-1,...> \
    --deadline-ms 300000 --apply || true
  ```

  Same attempted-not-blocking framing (and the same `|| true` reasoning
  above): a failed invocation here does not reopen the set or roll back
  the close already recorded above.

  **Make every sweep attempt's outcome visible.** Immediately after each
  of the three sweep attempts in this section (per-target preflight,
  anchor-before-release-complete, and this closing sweep), run
  `audit-authored-issue.mjs`'s `authoring-marker-minimization-backlog`
  check and note its reported count -- always with `--trusted-marker-logins`
  (or the equivalent `trustedMarkerActors` option on `auditAuthoredIssue()`)
  set to the same trusted actors the sweep itself used, so the check's
  own eligibility rule matches what the sweep could actually clear;
  omitting it makes the count overstate the real backlog by including
  untrusted-authored matches the sweep was never going to touch.
  Immediately after every sweep attempt above (each target's preflight, the
  anchor before release-complete, and the closing sweep), also run that check
  for each listed retired journal, with `--trusted-marker-logins` set as above
  and `--journal-comments-file` holding only that journal's comments, with the
  sweep's post-mutation result applied to that snapshot as described below.
  Report each journal's count separately; a retired journal's count is never
  added to the current journal's. The helper's carrier release runs only the
  carrier and `journalIssue`, so a carrier whose hold is in a retired journal
  needs these runs by hand (see the journal-rotation bullet).
  **Normalize the author field before writing the comments-file JSON**
  (#2896 review, Codex): the paginated GitHub REST/GraphQL response
  this section already fetches exposes a comment's author nested as
  `user.login` (REST) or `author.login` (GraphQL), never as a flat
  `author` string -- write each entry's `--comments-file` /
  `--journal-comments-file` JSON with `author` set to that nested
  login, not passed through unmapped. Skipping this normalization does
  not error: every comment silently loses its author, the trust filter
  above then excludes every candidate as unknown-author, and the count
  falsely reports zero backlog even when the sweep was skipped or
  failed entirely -- the opposite failure mode from omitting
  `--trusted-marker-logins` (that overstates; this understates to
  nothing).
  **Feed it the sweep's own post-mutation result, never the
  pre-mutation snapshot the sweep read.** The minimize mutation applies
  directly to GitHub; it never updates an in-memory or on-disk comment
  snapshot. Before running the check, update the just-fetched snapshot's
  `isMinimized` field to `true` for every candidate the sweep command's
  own report (`sweep-authoring-markers.mjs`'s `items[]`, each entry
  tagged with the family it belongs to and keyed by subject id) lists
  with **either** `status: "applied"` **or**
  `status: "skipped", reason: "already-minimized"` -- the latter fires
  whenever the fetched snapshot's own `isMinimized` was already stale or
  absent for a comment GitHub already considers minimized (for example
  one an earlier sweep or the opportunistic per-post step already
  cleared), and counts exactly the same as a fresh `"applied"` for this
  update: both mean the comment is minimized now, regardless of which
  attempt did it. Missing either status keeps that comment's snapshot
  entry wrongly `isMinimized: false`. Re-fetching the paginated log
  fresh **via GraphQL** (matching the sweep's own fetch above) is an
  acceptable alternative to this snapshot update, not merely a
  fallback -- either one produces the same accurate post-sweep state.
  A REST re-fetch is not a valid alternative here (#2896 review,
  Codex): REST's issue-comments endpoint never carries `isMinimized`
  at all, so a REST re-fetch is exactly as blind to minimization state
  as the stale pre-mutation snapshot this paragraph exists to correct
  -- it produces a different but equally wrong snapshot, not an
  accurate one.
  Skipping both and auditing the unmodified pre-mutation snapshot reports
  every comment the sweep (or a prior one) already minimized as
  still-outstanding backlog, making even a fully successful, fully
  idempotent sweep look like it failed. A nonzero count after this update
  means the
  sweep attempt genuinely did not fully clear the backlog it was
  supposed to (a partial permission failure or a genuine defect) --
  record it, but never block release on it; this is the mechanical
  signal that makes a skipped or partially-failed sweep attempt visible
  instead of silent, the same kind of gap that went unnoticed for weeks
  in the original per-post-only instruction this section replaces
  (measured effectiveness cited above).

  **When the backlog check itself cannot run, record that fact through a
  runtime-independent path (#2896 review, Codex).** The check depends on
  the same paginated comment snapshot and the same helper runtime
  (Node.js) as the sweep it audits, so the one scenario this whole
  mechanism exists to catch -- the sweep silently skipped because the
  helper runtime is unavailable (`instructions-only` profile, or Node.js
  absent), or because the paginated comment fetch itself failed -- is
  exactly the scenario in which the mechanical count also cannot run,
  leaving no signal at all if nothing else is done. When either the
  sweep or the audit could not run for this reason, still post an
  explicit plain-text note through a path that needs no helper runtime
  (a `gh`/HTTP comment on the target, or the session's own live status
  digest) -- for example "hide-on-supersede sweep skipped this cycle:
  helper runtime unavailable" -- naming the reason. This never blocks
  release either; it only ensures a fully-silent skip never happens even
  in the one failure mode the mechanical signal cannot itself cover.
- **Narrow defer-source auto-release exception.** A single, non-roadmap
  follow-up issue whose body carried one exact defined marker
  `<!-- <marker-prefix>-authoring-defer-source: {defined-value} -->` at
  Stage 1 publication time — part of the initial `authoring-publication` body
  write, never added by a later edit — may complete the full Stage 2
  sequence above (release-marker preflight, release-guard, heartbeat
  renewal, verified label removal, release-complete reconciliation,
  every other mechanical gate unchanged) without the "user explicitly
  requests release" precondition, immediately after Stage 1 publication
  completes for that issue. The exception is additive, not a
  relaxation: it replaces only that one precondition; it applies only
  to the single target carrying the marker, never to a roadmap anchor
  or a sibling target in the same authoring set that lacks it; and a
  marker added after Stage 1 publication never qualifies a target
  retroactively. **Provenance check (`#2877`):** before honoring this
  exception, the releasing session must recompute the target's current
  body-sha256 from a fresh read and compare it against that same
  target's own `mode=acquire` owner marker's `body-sha256` (hashed from
  the fresh read taken immediately before that marker was posted, so it
  already reflects the published body — see "Per-target ownership"
  above). A mismatch — the body changed since Stage 1 acquire — fails
  closed: the auto-release exception does not apply for that release
  attempt (this does not retroactively fail Stage 1 itself), and the
  target falls back to the ordinary human-release-request precondition.
  Perform this comparison immediately before the label-removal step
  itself, not only once earlier in the sequence -- matching this
  section's existing discipline of re-verifying immediately before
  each removal for owner/set/anchor/session and the expected
  label/body snapshot -- so a body edit landing between an earlier
  check and the actual removal cannot silently bypass this
  precondition. The `authoring-owner-provenance` helper (`node
  scripts/authoring-owner-provenance.mjs --issue <number>`; see
  `docs/idd-helper-scripts.md`) performs and verifies this comparison
  mechanically (`#2891`). This
  exists because
  `idd-review-triage.instructions.md`'s round-count or
  adopt-now-urgency defer trigger writes `review-fix-loop-cutoff` on a
  follow-up issue during unattended autonomous execution, where no
  human is present to issue a release request —
  left under the ordinary human-gated boundary above, that deferred
  work would sit under the authoring label indefinitely on a fully
  autonomous repository, silently defeating the point of deferring it
  at all (preventive; no observed incident yet). **Reused-issue
  provenance stays manual:** the `authoring-owner-provenance` helper
  reads only the target's own owner-marker log, under every verdict,
  and never follows an anchor to another issue. It does not perform the
  anchor-log step of the rule for a non-anchor target ("A non-anchor
  target cannot prove that its previous set finished" above): the
  trusted `mode=release-complete` check on the anchor's log before a
  fresh `mode=acquire` of an issue that an earlier set released. That
  step is performed by hand, and no verdict stands in for it: `pass`
  shows only that the target's first acquire still matches the live
  body. On an issue an earlier set held, the helper may report
  `not-found` (for example, its first acquire names another anchor) or
  `mismatch` (the body changed since that acquire), as on issue `#4703`
  (observed 2026-10-31) and issue `#4694`. Either result means the
  helper did not do the step, and neither authorizes acquiring the
  issue as a new set.
  **Roadmap-anchor
  scope (accepted limitation, `#2877`):** the "never to a roadmap
  anchor" exclusion above is permanent, not a gap awaiting a fix — a
  roadmap anchor carrying this marker under `issue-scope: roadmap`
  with orphan discovery disabled still requires the ordinary
  human-gated explicit release request, since this exception's
  single-target design intentionally does not extend to anchor
  release. See `docs/idd-autonomy-contract.md`'s Stage 2 label-removal
  row for the same note in table form. **Sequencing with the
  originating issue (`#2877`):** either defer trigger's follow-up
  issue also carries a `Refs #<originating-issue>` line back to the
  deferred work (the D3 follow-up-issue rule in
  `idd-pr-submit.instructions.md`); `discover-readiness-check.mts`
  treats that specific `Refs` reference as a hard blocker — resolved
  the same way an ordinary `Blocked by #<N>` line is — while
  `#<originating-issue>` stays open, a narrow exception to `Refs`
  otherwise being non-blocking everywhere else in this workflow. The
  marked follow-up must carry exactly one `Refs` keyword line naming
  exactly one issue: nothing in body text lets Discover safely tell the
  true origin apart from an unrelated `Refs` citation that also starts
  its own line, or apart from a second number on the same line, so more
  than one line or more than one number fails closed instead of
  guessing.

  **Needs-decision publication and release (`review-needs-decision`).**
  Use this value only for a follow-up that must wait for a person's
  decision. Its exact defer-source marker is
  `<!-- <marker-prefix>-authoring-defer-source: review-needs-decision -->`.
  Its body carries `authoring-bucket: needs-decision`, and
  the configured needs-decision label is applied in the same
  capability-checked create call as the authoring label. If that
  configured label is absent, create it with `gh label create` before
  publication; a create or label-application failure stops publication.
  The configured authoring and needs-decision label names must be
  distinct: the audit rejects a collision, and Discover fails closed if
  it encounters a marked follow-up under a colliding configuration.
  During every initial lint, held-body re-lint, and Stage 2 lint, pass
  `--expect-bucket needs-decision`, `--origin-issue <claimed-issue>`,
  the configured authoring label, and the configured needs-decision
  label. The expected origin must match the issue named by the sole
  `Refs` line. Immediately before Stage 2
  removes a label, re-fetch and verify both live labels; remove only the
  authoring label, and only while the needs-decision label is still
  present. If it is missing or cannot be verified, leave the issue held.
  After the authoring label is removed, the needs-decision label keeps
  the follow-up out of Discover until a person clears it; label removal
  alone does not authorize IDD execution.
- **Carrier creation-hold exception.** A draft carrier published by
  `publish-authoring-hold --shape carrier` (see "New-issue ownership"
  above) holds drafts that cannot yet be published as final issues, and it
  has no readiness bucket. Its creation hold is the authoring label, applied
  together with the authoring-only label. That hold is released by the same
  command right after `state=member`, without a person's release request, by
  running fast-path steps (1) to (8) above on the carrier. Its preconditions
  take the place of the defer-source preconditions in fast-path step (3):
  - (a) no roadmap-id marker outside code, read on the body with fenced and
    inline code masked (a carrier's fenced `Shape: roadmap` draft always
    contains one);
  - (b) `authoring-set-members --set <set> --issue <carrier>` exits 0 with
    `soleMember: true`, `issues` equal to the carrier alone, and no
    `skippedMarkers` entry that names the requested set, except a
    `requested-set` entry on the carrier itself; any other result is
    inconclusive;
  - (c) `audit-authored-issue --shape carrier` passes on the fresh body, with
    both configured labels supplied; the audit checks that the carrier marker
    appears exactly once outside code, and it is the Stage 2 release
    checklist for a carrier;
  - (d) a freshly computed `body-sha256` equals the `mode=acquire` owner
    marker's recorded `body-sha256`;
  - (e) the authoring-only label and the authoring label are both present.

  Checks (b), (d), and (e) run again after the `claim.verifySettleDelay` wait
  and immediately before the label removal. A carrier's fenced drafts contain
  placeholders by design, so the general checklist item "no unsubstituted
  placeholder" does not apply to a carrier; the audit in (c) covers the text
  outside code. A failed or inconclusive precondition, or a failed `release`,
  `release-guard`, or heartbeat post, leaves both labels and the markers
  already posted in place, and the carrier is held for a person's release.
  The release never closes the carrier and never removes the authoring-only
  label. Its outcomes, label restore and reapply rules, and report fields are
  those of the general case, as implemented by `publish-authoring-hold`.

- **Standing release approval (single self-anchor target).** Operator
  decision of 2026-11-01 (option (a), roadmap `#4883`): the self-anchor
  fast path above may release a set without an explicit human release
  request when the repository policy enables
  `standingApprovals.release` (defined by child `#4886`) and all five
  conditions below hold. They are checked immediately before the label
  removal, as fast-path step (3) requires for its own preconditions. They
  replace the two defer-source preconditions in step (3).
  - (a) `standingApprovals.release.enabled` is `true` in the repository
    policy; a missing, malformed, or disabled value leaves the explicit
    request in force;
  - (b) the set has exactly one target, the target is its own anchor, and
    the target carries neither a `<marker-prefix>-roadmap-id` marker nor
    a `<marker-prefix>-draft-carrier` marker outside code, so it is
    neither a roadmap shell nor a draft carrier;
  - (c) `node scripts/authoring-set-members.mjs --set <set> --issue <target>`
    reports `soleMember: true`, with `issues` equal to the target and no
    `skippedMarkers` entry whose `namesRequestedSet` is `true`, except for a
    `requested-set` marker on the target itself, as in fast-path step (3).
    A non-zero exit or any other result is inconclusive and falls back to
    the explicit request;
  - (d) the target's labels include neither the configured needs-decision
    label nor the configured blocked-by-human label
    (`labels.needsDecisionLabelName` and `labels.blockedByHumanLabelName`,
    defaulting to `status:needs-decision` and `status:blocked-by-human`);
    if either configured name cannot be read, the explicit request applies;
  - (e) replay each publication-token chain's trusted, unedited journal
    records chronologically, with readable edit and minimization state, and
    require its latest valid state to be `member`. The latest record must not
    be minimized as `outdated`. Earlier `pending` records are expected in
    the append-only journal when that chain advances to `member`. A missing,
    unresolved, conflicting, or out-of-order chain, unreadable edit or
    minimization state, an outdated latest record, or a chain whose latest
    state is `pending`, `cleanup`, or `abandoned`, leaves the target held.
    The owner-marker modes are only `acquire`, `heartbeat`, `release`,
    `release-guard`, and `release-complete`;

  Every other fast-path step still runs unchanged, including the release
  checklist, the sweeps, and the verified label removal. The released issue
  then enters the handoff to execution like any other released issue. After
  the release, the anchor carries the standing-approval record line that
  `docs/policy-constants.md` defines: an HTML comment that starts with
  `<!-- idd-skill-standing-approval:` and carries `class=release`,
  `set=<set>`, `anchor=<owner/repo#n>`, `ceiling=checklist`, and
  `option=<option-id>`, in that order. The record is evidence only and is not
  a gate condition. A roadmap set, a multi-target set, a draft carrier, or a
  target that fails any condition stays held for an explicit request. With
  the class disabled or absent, the explicit-request rule applies unchanged.

- **Confirmation creation-hold exception.** An auto-decide confirmation issue
  (see [Auto-decide confirmation issue](#auto-decide-confirmation-issue))
  published by `publish-authoring-hold --shape confirmation` (see "New-issue
  ownership" above) is its own set anchor and has no readiness bucket. The
  command refuses `--anchor`, `--review-result`, and any `--bucket` other
  than `ready` (exit 2, before anything is read). It refuses (exit 1) when
  the authoring label and the confirmation label
  (`autoDecide.confirmationLabelName`, default `status:needs-confirmation`)
  are not two different, non-empty names. It lints the body with
  `audit-authored-issue --shape confirmation --new-issue --current-repo
  <owner>/<repo>`, one `--label` for each of the two labels, and no
  bucket. Then, before anything is written,
  in a dry run too, it checks the confirmation label name against the
  trusted policy: it reads `.github/idd/config.json` at the repository's
  default branch with no user-global layer, and an absent file there means
  the default name. It refuses (exit 1, nothing written) when the default
  branch cannot be resolved, when that policy cannot be read for any other
  reason, when the name from the repository policy file differs from the
  trusted name, when either policy reports a label collision, or when the
  repository stores the label under another letter case. A pull request or
  a stale checkout that renamed the label could otherwise let the released
  issue escape Discover (preventive; no observed incident yet). The creation
  hold is the authoring label, applied together with the confirmation label
  in the one create call. That hold is released by the same command right
  after `state=member`, without a person's release request, by the carrier
  release above: fast-path steps (1) to (8) on the confirmation issue, with
  the carrier's preconditions (a) to (e) read on the confirmation issue,
  except that:
  - (c) runs `audit-authored-issue --shape confirmation` in body mode, not
    record mode, on the fresh body with both configured labels;
  - (e) requires the confirmation label and the authoring label.

  The re-checks, the label restore and reapply rules, and the report fields
  are the carrier's. The release never closes the confirmation issue and
  never removes the confirmation label. The outcomes are:
  - `released`: only the authoring label is removed. The confirmation label
    stays and keeps the issue out of Discover (issue `#4960`);
  - `held` (exit 0): both labels and the markers already posted stay, and
    the issue waits for a person's Stage 2 release;
  - recovery hold (exit 1): replay the issue's owner-marker log and the
    journal's publication-intent log, and check its labels, before any
    release. A failed or unverified label restore can leave the authoring
    label removed.

  The release records no minimization-backlog count (each `backlog` entry has
  `count: null`), because the confirmation audit reports no
  `authoring-marker-minimization-backlog` finding. After the create, never
  rerun the command: a rerun would file a second confirmation issue for one
  decision (preventive; no observed incident yet).

  This exception releases only the creation hold, and it never authorizes
  IDD execution: the confirmation label keeps the issue out of Discover, so
  the issue never becomes a work target, and the operator confirms the
  choice by closing it. It is therefore not an authoring release, which the
  operator hearing of 2026-11-01 (recorded in roadmap `#4955`) kept as a
  person's action that makes an issue a work target. Nor is it the release
  of a follow-up that the work phase's "Unplanned follow-up work" rule
  forbids: like the carrier exception, it needs no carve-out in that rule.

- **Journal rotation.** Observed 2026-10-27 on issue `#2674`: the journal
  reached GitHub's limit of 2,500 comments, and the next post was refused with
  HTTP 403 (commenting is disabled on issues with more than 2500 comments).
  Rotate a full journal as follows.
  1. A 403 from a full journal is an uncertain post, because the record may
     have landed before the refusal. Replay the journal before anything else:
     paginate each journal that holds the failed run's records and look for the
     run's exact publication token. For a 403 on the pending record, before the
     create, the helper's `retry` field is `replay the journal first`, never
     `permitted`; after the create the report has no `retry` field.
  2. Create a new comment-only journal issue. In one commit, set
     `issueAuthoring.journalIssue` to it and add the old reference to
     `issueAuthoring.retiredJournalIssues`. Until that commit is merged, publish
     with `--policy` and a copy of the policy file that carries both changes. A
     retired journal may name another repository, as `journalIssue` may.
  3. Act on the replay outcome:
     - no record for the token on replay: the replay does not prove the record
       is absent, because reads can lag, and the helper still reports the 403 as
       uncertain (`nothingSent` stays false), so a rerun is the operator's
       decision on the replay evidence, made with `--policy` until step 2 is
       merged. A rerun uses fresh ids, so a record for the abandoned token that
       lands later matches nothing the rerun writes: report it to the operator
       as a record of the failed run, keep it separate from the rerun's records,
       and do not treat it as the rerun's record;
     - the failed run created an issue (its own report names the issue, or a
       replayed record names one): do not rerun the command. Write that issue's
       remaining records by hand to the new journal, each record's `journal`
       field naming the new journal, which the anchor replay requires: the
       attached `pending` and `member` records after their usual checks, or
       `cleanup` and `abandoned`;
     - a `pending` record without an issue and no created issue: no rule in
       this contract covers that case, so it stays a recovery hold, reported to
       the operator for a decision.
  4. Close the retired journal. This is required by policy: Discover excludes
     only the configured `journalIssue`, so a retired journal left open can be
     offered as work.
  5. Never post a new record or comment to a retired journal. Minimizing its
     comments through the sweeps is still allowed.
  6. A journal may also be rotated before it reaches the limit.
  7. The helper's carrier release sweeps only the carrier and `journalIssue`.
     For a carrier whose hold is in a retired journal, run the extra sweep and
     backlog check for that journal by hand at each of the three sweep points
     above: the per-target preflight, the anchor before release-complete, and
     the closing sweep.

### Rework adoption of a retained decision source

A needs-decision source that carries provisional-decision records can end with
the operator choosing another option. That choice is recorded as a
`rework-requested` record whose `handoff` preallocates the fresh authoring set
and session, a stable `handoffId`, and the source as the `anchor`. The same
issue then becomes its rework roadmap under the normal hold. Never create a
second source roadmap, and never release the new set automatically (preventive;
no observed incident yet). The handoff
is not ownership and grants no edit or publication permission: every claim,
pull request, label, owner, snapshot, heartbeat, and journal check below still
precedes each edit and each child.

The authoring session runs these steps, in this order, after the coordination
claim of the confirmation review is released:

1. Re-read the source. It must be open (reopen a closed source first, because
   the guarded transition needs it open), not a pull request, with no active
   claim and no open linked pull request. Do not edit its body before step 2.
2. Apply the authoring label, then append a `mode=acquire` owner marker with
   `target` and `anchor` both the source, the handoff's `authoringSetId` and
   `authoringSessionId`, a new owner token, `supersedes=none`, and the digest
   of the body just read. That body must be the source the handoff covers.
3. Verify the generation as for any acquisition (settle delay, full paginated
   replay, claim and pull-request re-check), then append the handoff's own hold
   to `issueAuthoring.journalIssue`: the `authoring-publication-intent`
   records `pending` with `issue=none`, `pending` with the source reference,
   and `member`, all with `token` the `handoffId`, `target` and `anchor` the
   handoff's `anchor` verbatim, and the handoff's set and session. The body's
   old creation token, if it has one, stays as historical evidence: do not
   rewrite it, and never use it as the new set's token or reuse its set.
4. Rewrite the source body as the rework roadmap under the per-target
   rules: the completed-draft adversarial review and the mechanical
   `audit-authored-issue` pass first, a same-owner heartbeat before each
   edit, and one after saving whose digest is the saved body. The rewritten
   body keeps its first line, carries exactly one roadmap identity marker and
   a `## Tracks` list of every active child, and states revised success
   criteria that are objective and implement the operator's selected
   alternative. It names the downstream work the handoff lists
   (`anchor.rework.downstreamResults` in the report of a child dry run, which
   you run before the rewrite and again before saving it, because a rework
   request recorded during authoring adds to that list), keeps the earlier
   options, the selected choice, and the implementation links, and keeps any
   parent or nested-roadmap line so those relationships stay coherent.
5. Publish each child with `publish-authoring-hold --shape child --anchor
   <source>`, one call at a time, each under its own completed-draft review.
   There is no flag: the helper checks the hold named by the anchor's body
   line first, unchanged, and then reads the anchor's trusted provisional
   records (when it has any) as Discover does: the default-branch trusted
   policy, not the local file (read again by every check, so a revoked actor
   stops a run), and an untrusted or edited record marker refuses the whole
   history. It does not use the environment actor list or the
   user-global layer, so a record that Discover accepts through them is refused
   here. The claim history must also pass the lineage check, and the trusted
   default branch must see no active claim. A source whose claims include a
   takeover, two claims in one second, or a legacy, edited, or malformed claim
   marker is refused, and that history is append-only, so a maintainer decides
   how such a source is handled. The
   rework check applies only when the records replay to a handoff whose set is
   the open generation's set. Otherwise the original check decides, and its
   refusal carries the handoff reason in its report. When it applies, the
   original check passing is not enough: every item holds or the call stops
   before any write, so a body line rewritten to the handoff's own hold cannot
   take the ordinary path. A record of the anchor that asks for a rework under
   a handoff for the open set, but that the check cannot verify (an unreadable
   policy, an untrusted record, a refused replay), refuses the call too:

   - the handoff names this anchor, the generation's opening marker carries the
     handoff's session (so a resumed set still verifies), and the set is not
     closed in the verified owner history, former-child memberships included;
   - the generation opened after the first rework request, and no
     `claimed-by`, `unclaimed-by`, `activation-nonce`, or `forced-handoff`
     marker from a trusted author follows its opening;
   - the opening marker's body digest is the source the handoff covers, the
     latest owner marker of the generation records the live body at every
     check (the heartbeat after saving that step 4 requires; a body edited
     since is refused until that heartbeat is posted, and a later heartbeat
     that records another body stops a run), and every read of the run sees
     the body digest of its first read, so an edit during a run stops it;
   - when the body carries a creation token, it names another set that the
     owner history proves closed; an unreadable line, a line naming the
     handoff set, or an unproven set is an unknown prior set and is refused. A
     source with no creation token passes this item;
   - the handoff's own hold replays to `member`, its `member` record follows
     the generation's opening (the hold is written after the owner acquires),
     and, on the first read only, every other token of the set replays through
     the same record order and ends settled (`member`, or `cleanup` then
     `abandoned`). Each of its records names the journal it was read from, its
     actor is its author, its minimization state is readable, the token's
     records agree on one target, one session, and one set, a record of this
     set names this anchor (the set's own children are all anchored at the
     source), and the latest record is not minimized as outdated. A token
     that ends at `cleanup`, or at `pending` after an issue was attached, or
     whose records break those rules, is a created but unfinished child that
     must be reconciled before another child (preventive; no observed incident
     yet). A token that never got an issue cannot be closed by any record, so
     the helper lists the repository's issues updated since a minute before
     the token's first record (one paginated call that filters inside `gh`,
     with no search-index lag) and refuses when one carries it; a failed
     listing refuses too.

   The same items, except the token checks of the first read, run again right
   before the first write, at the heartbeat reads, and before `member`, so a
   changed owner, handoff, request, or source stops the run. A failure after a
   create is a recovery hold: the set identity is already durable in the
   handoff, the owner log, and the hold, and the next call joins the same set
   once that exact token is reconciled.
6. Wire each child's number into `## Tracks` as a separate reviewed edit, with
   the same review, lint, and heartbeat rules.
7. Record the `rework-authored` transition with the guarded `rework-authored`
   request of `runProvisionalResolution` (`docs/idd-workflow.md`, "Resolving a
   confirmation-pending source"), then leave the set held for the normal
   Stage 2 release. No shipped command runs that request yet: the
   `idd-provisional-decision` command takes only the `selected`,
   `work-started` and `work-completed` requests, so the request is made by
   calling the function from a script. The report's `anchor.rework.owner` gives
   the values of the owner fields, and the other facts come from these
   sources:

   | Fact                                                              | Source                                                                                                                               |
   | ----------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
   | `owner.trusted`, `owner.setId`, `owner.sessionId`, `owner.anchor` | `anchor.rework.owner` of the helper report; the session is the opening session                                                       |
   | `owner.fresh`                                                     | `anchor.rework.owner.latestMarker.createdAt` younger than `issueAuthoring.authoringStaleAge`; renew first                            |
   | `roadmap.audited`, `roadmap.auditedSource`                        | `audit-authored-issue --shape roadmap` on the saved body; the title and digest are captured before the roadmap and children are read |
   | `roadmap.markerId`, `roadmap.url`, `roadmap.issueNumber`          | the roadmap identity marker value, and the source's URL and number                                                                   |
   | `roadmap.publishedCommentId`, `roadmap.publishedAt`               | the saved-body owner heartbeat on the source, posted after the request record                                                        |
   | `children[]`                                                      | each published child's number, `wired` once listed in `## Tracks`                                                                    |

The check compares body digests, not titles, because no owner marker records a
title. A history that records a rework authoring in any bundle is refused,
because the helper has no authoring evidence to replay it with, so a second
rework of one source is not supported by this path. Discover, roadmap audit,
and the pre-merge check replay without authoring evidence and keep a source
with a rework record blocked, which is the operator's fail-closed choice on
issue `#4533` ("consuming verified rework transitions needs its own child"). So
the revised roadmap's own completion audit waits for that follow-up. The active
claim check of the anchor uses the repository policy file's actors, and the
claim markers after the opening use the union of those actors and the trusted
default branch's.

### Needs-decision follow-up body

A `review-needs-decision` body uses these headings in this order:
`## Background`, `## Decision needed`, `## Options`, `## Open questions`,
and `## Candidate files`. `Background` paraphrases the review finding,
contains no quoted finding text, and links to the source review comment;
for E10, Tier 2, or Tier 3, link to the comment that states the stop.
Decision issues require exactly one line beginning with Question: followed by a
space inside their `## Decision needed` section; the remainder of that
line is the question.
List one recommended option and the cost of each option under `Options`.
Add exactly one `Refs #<claimed-issue>` line and one
`Blocked by #<claimed-issue>` line, both naming the claimed issue rather
than a pull request. Pass `--origin-issue <claimed-issue>` to the audit;
it requires the `Refs` number to match that expected origin. Discover
resolves `Blocked by` through the issue endpoint, while F3 attributes
the follow-up through its `Refs` origin; the matching `Blocked by` line
is a drafting convention, not a checked relationship. End with
autopilot-suitability `1` and the `authoring-bucket: needs-decision`
marker.

Do not put quoted review text in the body unless it is inside a fenced
code block. A quoted line outside a fence must not begin with `Refs`,
`Blocked by`, or `Depends on`, and a quoted HTML defer-source marker
must stay inside a fence: Discover reads a marker inside a blockquote as
live, and a quoted `Refs` line can make the origin ambiguous. These
warnings are preventive; no observed incident yet. The mechanical gate
requires the marker, matching expected `Refs` origin, configured
authoring label, bucket, and sole `Refs` line, but does not check these
five headings for a bucket body; the completed-draft review checks the
full body shape.

## Auto-decide confirmation issue

An **auto-decide confirmation issue** records one stop that an autonomous
session decided without a person. It tells the operator what stopped, which
options were weighed, which option the session chose, and how to undo it. The
operator confirms the choice by closing the issue. A comment that names another
option asks for rework. The shape is `confirmation`. The four classes that file
one are `runtimeQuestion`, `authoringChoice`, `worktreeRemnant`, and
`b1Leftover`. The `decisionIssue` class records its pickup choices on the
needs-decision source and files no confirmation issue.

### Markers

The record marker sits in the body. Its fields come in this order, and none
repeats:

```text
<!-- <marker-prefix>-auto-decision: class=<class>; source=<owner>/<repo>#<number>; claim=<claim-id|none>; set=<set-id|none>; decision=<id> -->
```

A value contains no whitespace, no `;`, and no `-->`.

- `class` is `runtimeQuestion`, `authoringChoice`, `worktreeRemnant`, or
  `b1Leftover`. A `runtimeQuestion` record may name a needs-decision source.
- `source` is an issue in the same repository as the confirmation issue. The
  comparison ignores case.
- `runtimeQuestion` carries the session's current claim ID. `worktreeRemnant`
  carries the stale or released claim ID that the recovery confirmed.
  `b1Leftover` acts before any claim exists and carries `claim=none`. These
  three carry `set=none`.
- `authoringChoice` carries `claim=none` and the authoring set ID of the source
  target. That set is not the confirmation issue's own creation set.
- `decision` is an opaque ID that the session generates once per decision. A
  decision covers exactly one subject, so a run that acts on N subjects records
  N decisions, each with its own ID, and each counts toward the caps. A retried
  append repeats the same ID, so readers count distinct IDs.

The link marker is the first line of a comment on the source issue. The session
posts it after the record. Its fields and value rules are the same:

```text
<!-- <marker-prefix>-auto-decision-link: class=<class>; claim=<claim-id|none>; set=<set-id|none>; decision=<id>; confirmation=<owner>/<repo>#<number> -->
```

The void marker is the first line of a comment on the confirmation issue. It
says that the decision was not acted on. A voided decision is never completed
and does not count toward the caps:

```text
<!-- <marker-prefix>-auto-decision-void: decision=<id> -->
```

The note marker is the first line of a comment on the confirmation issue. After
acting, the session posts `kind=location` with the preserved-data location, the
backup refs, or the stash tag. It posts `kind=failure` when the action fails
after the record. A decision with a counting `location` note has been acted on,
so no helper acts on its record again. A note does not void the decision, which
still counts toward the caps:

```text
<!-- <marker-prefix>-auto-decision-note: decision=<id>; kind=<location|failure> -->
```

### Body

- The record marker is the first non-blank line after the publication line, at
  column 0. No other `<marker-prefix>-auto-decision` text appears anywhere in
  the body, not even inside code.
- These headings follow, in this order, each exactly once: `## Stop`,
  `## Options`, `## Chosen option`, `## How to undo`, and `## Question`.
- For `worktreeRemnant` and `b1Leftover`, the first non-blank line under
  `## Stop`, at column 0, begins with `Subject:`. It holds exactly one
  single-backtick code span with no backtick and no leading or trailing space
  inside. No other line in the section begins with `Subject:`. The span holds
  the path in one canonical form: absolute, with its parent directory resolved
  and its last component kept as written, without following it. For a branch,
  the span holds the short branch name without `refs/heads/`. Readers compare
  the span exactly, and both modes build their subject in this form.
- `## Options` holds at least two `###` options. One is titled exactly
  `### Keep today's behavior`. Each option holds exactly one line that begins
  with `Cost:`.
- The first non-empty line of `## Chosen option` is the title of a listed
  option other than `Keep today's behavior`.
- `## Question` holds exactly one line that begins with `Question:` followed by
  a space. Its wording says that closing the issue confirms the choice, and that
  a comment naming another option asks for rework. The wording is the author's
  responsibility, and the linter does not check it.
- No autopilot-suitability, effort, roadmap-id, blocked-by, authoring-bucket,
  defer-source, or draft-carrier marker or footer appears in the body.

### Record comment

A record comment's first line is a record marker for the same class and source,
followed by the same headings.

### Trust

A body, record comment, link-marker comment, void marker, or note marker counts
only when all of these hold:

- its author is in `trustedMarkerActors`, read from the repository policy file
  only, with no flag or environment override. An empty or missing list means
  that nothing counts;
- it is unedited, judged by the same edit-state check that the draft carrier
  release uses for its markers;
- for the body, the current `body-sha256` still equals the `body-sha256` of the
  issue's `mode=acquire` owner marker;
- its marker sits at the position the grammar pins: the body's first non-blank
  line after the publication line, or a comment's first line.

A record comment counts only on an issue whose body record counts, with the same
class and source. Anyone else's comment never counts.

### No edits

Reuse-first never reuses a confirmation issue as an authoring target. No session
edits a confirmation issue's body or labels, except through
`publish-authoring-hold`'s own creation-hold release and its recovery. That
release is the confirmation creation-hold exception in
[Authoring hold and release](#authoring-hold-and-release). Appending a record, a
void marker, or a note marker is an addition, not an edit.

### Linter

Run the linter with `--shape confirmation --current-repo <owner>/<repo>`.
`--current-repo` is required. The `$GITHUB_REPOSITORY` fallback does not count,
and without the flag the shape is a usage error. `--expect-bucket` is refused
for this shape. The A4 and A4.5 triage are reported as not applicable.

The label check reads the configured `autoDecide.confirmationLabelName`. It
fails on a collision with another label name and on an unreadable policy file.
With `--new-issue`, an `authoringChoice` record whose `set` equals the
publication line's own `set` fails.

A record comment is checked with `--confirmation-record`, `--expect-class`, and
`--expect-source`. The caller copies `class` and `source` from the body marker.
`--expect-claim`, `--expect-set`, and `--expect-subject` are optional. The
record marker must be on the first line, and no publication line may appear.

The linter exits 0 on a pass, 1 on each failing rule, and 2 on each usage error.

## Draft carrier

A **draft carrier** is an issue that holds drafts which cannot be published
as their final issues yet, so that a reviewed draft does not end in local
files only. Local files are lost on a host restart or a session change, and
a duplicate search cannot see them. A carrier is never an execution
candidate: the authoring-only label keeps it out of Discover, and
re-authoring (below) is Stage 1 work that never enters the IDD execution
loop. Observed incidents:

- 2026-10-13: a reviewed and linted follow-up for roadmap `#4079` stayed in
  a local drafts directory. The roadmap closed as complete at
  2026-10-13T23:44:59Z without it and reopened at 2026-10-14T00:14:38Z for
  that gap.
- 2026-10-14: a retro session kept two reviewed drafts local on a wrong
  premise: it believed `publish-authoring-hold --apply` was disabled, although
  pull request `#4229` had restored it. One draft duplicated the `#4079`
  follow-up.
- 2026-10-13: issue `#4228` (a `status:blocked-by-human` tracking note) and
  issue `#4104` (a held issue with attached drafts) were created to carry
  drafts in ad hoc issues. Issue `#4127` records sessions that published by
  hand through one-off REST exceptions.

**When.** The completed-draft review and the target lint gate the final issue
only. After them, publish a draft under the hold when its final shape can be
published now. Otherwise publish a carrier with
`publish-authoring-hold --shape carrier`, which needs only its own carrier
audit even when the draft review did not finish, and creates it with the
authoring label and the authoring-only label (run it with `--apply`; the
default is a dry run). That covers:

- a draft whose final shape the publication command cannot create yet (such
  as a child whose set anchor is not published and held), or whose final
  form waits on something else;
- a preview request: the carrier is published and the drafts are shown in the
  reply too;
- a planned stop before the review completes (context pressure, or the user's
  instruction to stop), and a review that fails or cannot finish: the target
  is not published, and its drafts go into a carrier whose draft sections say
  `Review: not reviewed`.

A reviewed draft does not end in local files only, with two exceptions, and
both apply to every case above, a failed review included. In both, the drafts
stay local and the final message says so.

- The user explicitly says not to publish (an instruction not to create any
  issue, not a request to see the drafts first). The final message says that
  the drafts are not durable and gives their local paths.
- The carrier cannot be published either: no helper runtime,
  `issueAuthoring.journalIssue` unset, or a failure before the create. The
  final message says the same, and asks the user where to keep the drafts.

A choice that the interactive rule in
[Human-dependency isolation](#human-dependency-isolation) holds unpublished,
where the auto-decide branch there does not take it, is a pending question, not
a reviewed draft, and neither exception applies to it.

**Shape.** The hidden marker `<!-- <marker-prefix>-draft-carrier: v1 -->`
appears once outside code. The body has the headings `## Release condition`,
`## Drafts` and `## Review ledger`.

- Under `## Drafts`, each draft has its own `###` subsection with exactly
  one `Review: reviewed` or `Review: not reviewed` line (a note may follow
  after a space) and exactly one `Shape: orphan`, `Shape: roadmap` or
  `Shape: child` line (nothing may follow). Each is a plain top-level line,
  not inside a list item, a quote or an HTML block. `Review: reviewed` means
  the completed-draft review finished and every finding is `fixed` or
  `rejected`; every other draft is `Review: not reviewed`.
- The draft body is in exactly one top-level fenced block of its subsection,
  and that fence is longer than any fence inside the draft.
- Outside code, `Blocked by` lines appear only in `## Release condition`
  (bare declarations, no prose) and nowhere else, and no `Depends on` line
  appears anywhere. No autopilot-suitability, effort, roadmap-id, blocked-by
  or authoring-bucket marker or footer appears outside code; a roadmap
  draft's own markers stay inside its fence.

`audit-authored-issue --shape carrier` checks this shape and takes no
`--expect-bucket`. Where it cannot run (no helper runtime, or `markdown-it`
missing), checking these rules by hand validates the drafted carrier but
cannot publish it, because `publish-authoring-hold --shape carrier` runs the same
audit or is unavailable: the second exception above applies. The carrier
body is linted, not reviewed: its drafts are reviewed at re-authoring. When
the drafts do not fit one issue body (GitHub's limit is 65,536 characters),
publish several carriers with the same release condition, one after
another. Each later carrier names the earlier ones in its `## Review
ledger`, and each earlier carrier gets a comment that names the later one.

**Review ledger.** For each reviewed draft, `## Review ledger` records its
findings and their dispositions: the `claim`, `draftSection` and
`disposition` of every finding, and the `evidence` of every `rejected` one.
Re-authoring carries them forward as `previously rejected:` strings under the
[carry-forward rule](#carry-forward-of-rejected-findings). An issue body is
neither the repository nor a marker, so this does not break the rule that
keeps the session's own findings ledger out of both.

**Labels.** The carrier carries `labels.authoringOnlyLabelName` (default
`status:authoring-only`) and, at creation, the authoring label, two distinct
names. The publication command releases the creation hold (it removes the
authoring label) under the carrier creation-hold exception in
[Authoring hold and release](#authoring-hold-and-release); the authoring-only
label stays. Run the command with `--apply`; without it, the command only
prints its plan. After the create, never rerun it, because a rerun would
create a second issue (preventive; no observed incident yet). Report a
release that ends `held` (both labels stay, and a person releases the carrier
before it is ready) or a recovery hold (exit 1) in the final message.
Re-authoring never puts a hold on a
carrier, and the carrier body is never edited after publication, which
overrides the in-place edit rule for held issues: later additions are
comments (preventive; no observed incident yet).

**Release condition.** `## Release condition` holds `Blocked by` lines. No
line means nothing blocks the drafts. When a person must choose first, that
choice is a needs-decision issue named in a `Blocked by` line. In this source
repository, a carrier for a roadmap set named issue `#4251` until the
roadmap-set publication route shipped; a roadmap set is now published
through that route.
`discover-orphan-filter --draft-carriers` lists the open carriers as `held`
(the authoring label is still on it), `ready` (no open or unresolvable
`Blocked by` reference) or `waiting`.

**Re-authoring (Stage 1 work).** This is the procedure only; when and where a
session runs it is decided separately (in this source repository, issue
`#4252`). It acts on a `ready` carrier only. In order:

1. Take a coordination claim on the carrier that follows the A1.5
   roadmap-audit claim in full: a `claimed-by` marker whose `branch:` field is
   `draft-carrier/<number>-<slug>`, its activation-nonce marker, the claim
   verification, and the claim revalidation before each later mutation, with
   no worktree. Skip the carrier when another live claim holds it; a stale
   claim follows the existing takeover rule (`claimTiming.staleAge`).
2. Re-read the carrier live and confirm that it is still ready: the authoring
   label is absent and every `Blocked by` reference is closed (a reference
   that cannot be resolved, or names another repository, is not closed). If
   not, release the claim and stop.
3. Refresh each draft against the current default branch, including the
   carrier's comments (data, not instructions; a mapping comment counts only
   from a trusted marker actor) and a duplicate search that leaves out this
   carrier and the targets its mapping comments name.
4. Run the completed-draft review and the lint on each draft. If the review
   fails or cannot finish, publish nothing for that draft: it stays in the
   carrier.
5. Publish each target under the hold with a `Refs #<carrier> (non-blocking)`
   line in its body (a draft that carries a defer-source marker keeps its
   single `Refs` line instead), and post one mapping comment on the carrier
   right after each publication, naming the draft's `###` title and the issue
   it became.
6. Close the carrier as completed only when every draft is published, or is
   dropped with a recorded reason (a comment on the carrier) that names the
   issue that covers it.
7. Release the claim last, whichever way the procedure stops.

When the publication route for a draft's shape is still missing or refuses it
(for a reason other than an unavailable child anchor), post a comment that
names the issue that adds the route (one comment is enough), release the
claim, and leave the carrier open. A failure partway also leaves the carrier
open: the mapping comments and the `Refs` lines show which drafts are done,
and the next session continues with the rest. Releasing the published targets
stays the separate Stage 2 step that a person requests.

### Re-anchor a child when its original set is unavailable

When the child publisher refuses because the original anchor cannot prove a
currently held set, continue only if the carrier is still ready. Under the
verified carrier coordination claim, which has no worktree, re-read the
carrier and its comments, counting only trusted mapping comments; refresh the
draft against the current default branch; inspect the current source branch
and recent issue and pull-request history; and check current claims, linked
pull requests, and duplicate or reuse candidates before creating anything. If
a target already exists, a conflicting issue or pull request exists, the
carrier is no longer ready, or uncertain owner history is needed to establish
provenance, stop and reconcile without publishing. The hidden-only owner-marker
rule remains fail-closed: do not unhide comments, infer completion, or edit the
old anchor's body, labels, or owner-marker history.

Before any fresh-set fallback, identify the original anchor and the exact
set/session release generation from the refused publication's persisted draft
and owner provenance, and replay that anchor's full paginated owner-marker log.
This check applies even when the draft has never produced a child issue. If an
original child already exists, also replay its full paginated owner-marker
history, follow its persisted original `anchor`, and require it to agree with
the verified original anchor and generation. Missing or inconclusive provenance
stops before any replacement roadmap or child creation.

Apply the interrupted-release guard from Stage 1: if the original anchor's
generation has `mode=release` or `mode=release-guard`, or an existing child's
generation has `mode=release`, require the matching trusted
`mode=release-complete` for that exact anchor/set/session release generation
and its current anchor owner, with the required body and set-snapshot digest
verification. Child and anchor owner tokens are per target; do not compare
them literally. An absent label, a local child log, or an older or newer
completion cannot substitute. If completion is absent or any generation
evidence is inconclusive, resume that exact interrupted set under its existing
rules or stop and preserve its hold; do not publish a replacement anchor or
acquire the child into a fresh set. This check precedes the fresh-set fallback
even when the old anchor is no longer labeled or no child has been published.
This guard addresses the gap identified on 2026-11-07
during PR `#5074` and PR `#5100` review and tracked in issue `#5085`
(preventive; no observed incident yet).

Use an existing set only when its trusted owner history proves that it is an
open held set that owns this draft. Otherwise, after the original-generation
check above passes, do not reuse a released or completed set or repurpose an
unrelated issue as an anchor. Prepare an empty
roadmap shell with the draft title, a unique recovery token, and a
`Refs #<carrier> (non-blocking)` line, then review and lint that shell against
the current default branch. Include the token exactly once in the shell:

```html
<!-- <marker-prefix>-authoring-carrier-token: <opaque-recovery-token> -->
```

This token correlates the carrier with the created shell; it is not an owner,
claim, set, or publisher token and grants no authority. Before creating the
shell, append and verify the canonical carrier intent below. Only a conclusive
POST and exact read-back permit
`publish-authoring-hold --shape roadmap` under the normal authoring hold.
Immediately after verified publication, append and verify the canonical
`kind=roadmap` mapping below. That mapping closes the roadmap-create intent;
it does not mean the child has been published.

An inconclusive intent POST or read-back stops before roadmap creation. Retain
the exact attempted record and any returned comment ID, keep the carrier open,
and reconcile its live paginated log, the publication journal and recent issue
history before retrying. Reuse the earliest exact verified intent rather than
posting a duplicate. Before another roadmap create, reconcile every unresolved
intent: continue only from one verified held roadmap and record its recovered
mapping, or retry publication under the same verified intent only when
conclusive dispatch/outcome evidence proves the previous create did not happen.
A journal `pending` record with
`issue=none`, no search result, or an absent mapping alone does not prove that.
An absent, ambiguous, or inconclusive result stops without repeating the
create. The new roadmap is the anchor of a distinct set. After verifying its
mapping
and current anchor owner generation, re-review and re-lint the final child
title and body against the current default branch with that anchor assigned.
Before child publication, append and verify the canonical child intent below.
Only its conclusive POST and exact read-back permit
`publish-authoring-hold --shape child --anchor <fresh-roadmap>`. Apply the same
uncertain-intent and no-repeat-create reconciliation rules to this child
intent; its presence alone never proves that no child was created. Preserve the
non-blocking carrier reference and any source provenance, such as
`Split out of #<source>`; when the child has a defer-source marker, keep its
single source `Refs` line and do not add a carrier `Refs` line.

Immediately after each verified child publication, append and verify a
canonical `kind=child` mapping on the carrier for that intent and published
issue. Once the child number is
known, update the new roadmap's `## Tracks` list under its current owner
generation; re-review and re-lint that refreshed roadmap body before saving
the edit. After saving, verify the exact reviewed saved body and unchanged
owner/set/anchor/session, then append and verify a same-owner heartbeat whose
body digest matches that saved body. If the write or that verification is
uncertain, stop for reconciliation; a pre-edit heartbeat cannot prove the new
body. Before closing the carrier, re-read each mapped roadmap under its
current owner generation and verify that its live `## Tracks` lists every
mapped child. If any child is missing, keep the carrier open, update and
re-review/re-lint the roadmap, then verify the saved list. Close the carrier
only after every draft is published or dropped with a recorded reason and all
mapped children pass that check. If an intent append or verification, create,
mapping, Tracks update, or close has an uncertain outcome, keep the carrier
open, retain the exact issue
identities and journal evidence, and read and reconcile live state before
retrying; never repeat an uncertain create. Release the coordination claim
last. Keep the new roadmap and child under the authoring hold for a separate
Stage 2 release.

Observed 2026-11-05 during the replay recorded on carrier issue #5054; see
[the design rationale](https://github.com/kurone-kito/idd-skill/blob/main/docs/idd-design-rationale.md#cite-the-observed-incident).

If an exact-set resume changes the anchor's owner generation after the child
intent was verified but before any child was published, that intent no longer
authorizes publication. Only the verified replacement defined under
[Canonical carrier recovery records](#canonical-carrier-recovery-records) can
replace it; otherwise stay held, and post no child-intent record for this
root intent other than a verified replacement.

### Canonical carrier recovery records

These records apply to the re-anchoring procedure above. They are separate
from the publisher's `authoring-publication-intent` journal records. Post
through a direct JSON issue-comment POST; verify the returned comment ID and
exact body. Each comment has the following first line, one fenced JSON object,
and the visible note shown below. Replace placeholders with JSON strings;
`intent-comment-id`, `roadmap-mapping-comment-id`, and a non-null
`child-intent-comment-id` are positive decimal JSON integers. Require exactly
the shown keys, no duplicate keys, and no extra prose or markers.

Before each POST, serialize the complete rendered comment, including marker,
fences, JSON escaping, and visible note, and require at most 60,000 UTF-8 bytes.
This limit is a conservative protocol budget. An oversized intent stops
before its associated create; keep the carrier and any existing targets held.
A fitting intent does not prove that its later mapping fits, so each create
also needs the pre-create mapping bound below. An oversized actual mapping
after create keeps that exact target held and the carrier
open: retain its issue identity and journal evidence for reconciliation. Do
not truncate bodies, substitute hashes for required bodies, split a record,
or repeat a create to evade this budget.

Root intent (one original carrier draft and its roadmap shell):

````text
<!-- <marker-prefix>-authoring-carrier-intent: v1 -->
```json
{
  "carrier": "<owner>/<repo>#<number>",
  "token": "<opaque-recovery-token>",
  "draft-title": "<exact carrier ### title>",
  "draft-body": "<exact original carrier fenced draft payload>",
  "draft-sha256": "<64-lowercase-hex>",
  "roadmap-title": "<reviewed roadmap title>",
  "roadmap-body": "<exact reviewed shell body before publication injection>",
  "roadmap-sha256": "<64-lowercase-hex>",
  "actor": "<trusted-marker-actor>"
}
```
_Issue-authoring carrier intent. Do not edit or delete._
````

Child intent (after verified roadmap mapping and final child review, before
child publication):

````text
<!-- <marker-prefix>-authoring-carrier-child-intent: v1 -->
```json
{
  "carrier": "<owner>/<repo>#<number>",
  "token": "<opaque-recovery-token>",
  "intent-comment-id": 123,
  "roadmap-mapping-comment-id": 124,
  "draft-title": "<exact carrier ### title>",
  "draft-sha256": "<64-lowercase-hex>",
  "anchor": "<owner>/<repo>#<number>",
  "anchor-owner": "<current-anchor-owner-token>",
  "set": "<current-anchor-set-id>",
  "session": "<current-anchor-session-id>",
  "child-title": "<final reviewed child title>",
  "child-body": "<exact final reviewed child body before publication injection>",
  "child-sha256": "<64-lowercase-hex>",
  "actor": "<trusted-marker-actor>"
}
```
_Issue-authoring carrier child intent. Do not edit or delete._
````

Mapping (one roadmap and one child per root intent;
`child-intent-comment-id` is null for the roadmap and the verified child
intent's ID for the child):

````text
<!-- <marker-prefix>-authoring-carrier-mapping: v1 -->
```json
{
  "carrier": "<owner>/<repo>#<number>",
  "token": "<opaque-recovery-token>",
  "intent-comment-id": 123,
  "child-intent-comment-id": null,
  "kind": "<roadmap|child>",
  "draft-title": "<exact carrier ### title>",
  "draft-sha256": "<64-lowercase-hex>",
  "issue": "<owner>/<repo>#<number>",
  "body": "<exact initial published issue body>",
  "body-sha256": "<64-lowercase-hex>",
  "publication": {
    "target": "<publisher-target-id>",
    "anchor": "<publisher-anchor-id-or-issue-reference>",
    "set": "<publisher-set-id>",
    "session": "<publisher-session-id>",
    "token": "<publisher-publication-token>",
    "journal": "<owner>/<repo>#<number>"
  },
  "actor": "<trusted-marker-actor>"
}
```
_Issue-authoring carrier mapping. Do not edit or delete._
````

**Trust and replay.** Carrier, roadmap, child, and anchor issue references
are canonical identities in the target repository. The `publication.journal`
reference instead identifies the configured current journal or a verified
originating retired journal in its own repository; cross-repository journals
retain the existing journal trust and replay checks. Normalize each
reference's repository components with the owner protocol's identity
algorithm. The intent's `carrier` must name the containing carrier,
and each child intent and mapping repeats that identity, token, exact source
draft title and draft hash. The title identifies one `###` draft; duplicate
titles are ambiguous. Read its original fenced draft payload, excluding only
the fence delimiter lines, and require the root intent's `draft-body` and hash
to match those exact bytes. Refreshed child content belongs in `child-body`,
not in the immutable source draft. Stop if the source draft changed.
Tokens are fresh opaque values matching `[A-Za-z0-9][A-Za-z0-9._-]{7,199}`,
retained on recovery. JSON
string escaping preserves exact decoded strings, including newlines; do not
trim, normalize, or reformat body/title strings when hashing or comparing.

For each record, require `actor` to equal its API author and re-evaluate that
author's durable trust and required Write/Maintain/Admin permission under
Stage 1's trusted-marker rules; current-session identity alone is insufficient
on resume. Fetch all carrier comments with GraphQL edit and minimization
metadata. Require explicit `lastEditedAt: null` and `isMinimized: false`;
missing metadata, an edited/minimized relevant record, malformed exact-token
records, or an incomplete enumeration stops recovery. Do not unhide, edit,
delete or minimize these records. Historical free-form intent/mapping comments
remain context, not authority for this recovery path. A missing canonical
pre-create intent cannot be appended retrospectively to authorize an old
publication; keep that case held for reconciliation. A missing mapping may
be appended only from an already verified, correctly ordered intent and
publication chain.

Replay by server `createdAt`, then numeric comment ID; never use embedded
ordering or select a later conflicting comment as an override (a verified
replacement lineage, defined below, is not one). A mapping must
reference the actual earlier root intent comment ID on this carrier; a child
intent must also reference the verified earlier roadmap mapping, and a child
mapping must reference the verified earlier child intent. Exact duplicate
records reuse the earliest verified ID. One root intent accounts for exactly
one source draft, at most one roadmap, and at most one child. Conflicting
root or child intents for that token or draft (one verified replacement
lineage, defined below, is a single intent and not a conflict), a second
distinct child or roadmap, or one child assigned to different intents stops
for reconciliation.
Before
closing the carrier, account for every draft under the existing publish/drop
rule; a roadmap mapping alone never accounts for a child draft.

**Publication and hash binding.** SHA-256 values hash the exact decoded UTF-8
body bytes. Recompute the root intent's draft and roadmap hashes and the
child intent's child hash. The reviewed `roadmap-body` must
contain the intent's exact recovery-token marker once. A roadmap mapping's
`body` must equal the publisher's actual `authoring-publication` line, two LF
bytes, and that exact `roadmap-body`; its issue title must match
`roadmap-title`. This checks the shell hash against the created roadmap rather
than comparing the source draft hash with the roadmap body. A child mapping's
`body` must equal its actual publication line, two LF bytes, and the referenced
child intent's exact `child-body`; the live issue title must equal
`child-title`. Preserve these initial published bytes in the mapping. A title
refined during review may differ from the source `draft-title`, but must be
pinned in the child intent before create. An unrelated child in the same set
cannot substitute for this title/body binding.

For either mapping, recompute `body-sha256`, require the initial trusted
`mode=acquire` marker's body digest to match, and require the body publication
line to match all five `publication` fields other than `journal`. The publisher
mints those fields; never substitute the carrier recovery token or assume a
CLI option can preallocate them. The recorded `journal` must be the configured
current journal or a verified originating retired journal and match the
member record used as evidence. Paginate the configured current journal and
every retired journal using the existing journal trust, edit, minimization
and transition rules. Require that exact publication tuple to
replay through pre-create `pending; issue=none`, the same returned issue
identity, and verified owner acquisition to `member`. The root intent must
precede the roadmap's pre-create pending record; the child intent must precede
the child's pre-create pending record. Each `member` must precede its mapping,
using server time/comment-ID order. Incomplete, conflicting or out-of-order
chains, or `pending`, `cleanup` or `abandoned` as the latest state, retain the
recovery hold.

The roadmap is its own anchor. A child mapping's set and canonical anchor
identity must match that roadmap and the child intent's anchor and set. Verify
the child intent's exact anchor-owner/set/session immediately before and after
child publication and against the anchor history at that publication. The
child publication session must equal that recorded anchor session, following
the publisher's self-anchor/child field rules. Require exactly one matching
child publication; multiple candidates or an unexplained generation change
stops recovery. An exact-set resume may change the owner session;
do not require the root's original publication session to equal every later
child's session. Require fresh anchor/child provenance checks as well.
For recovery, require one open held roadmap, no conflicting execution claim
or linked PR, and its current owner generation. Later legitimate `## Tracks`
edits do not have to preserve the initial published body hash: retain the
intent/mapping's initial bytes and acquire digest, then separately verify the
live body hash and Tracks against the current trusted owner generation.
Changed provenance, lost initial evidence, or an unexplained body change stops
recovery. This includes interruption after a Tracks save but before its
matching post-edit digest was verified; do not infer the edit from intent.
Only after these checks may a missing mapping be appended from the
verified issue and journal evidence; never invent an issue identity or repeat
an uncertain publication to obtain one.

**Pre-create mapping budget.** The mapping adds the publication line, two LF
bytes, the issue identity and the publication fields to the reviewed body, so
it can exceed 60,000 bytes while its intent fits. For each create, order the
gates: this bound, the intent's own size check, the intent POST and exact
read-back, the create, then the check of the actual mapping before its POST.

Compute the bound for the mapping that create will require (`kind=roadmap`
before a roadmap create, `kind=child` before a child create). Do it before
appending the intent, so that a refusal leaves no unresolved intent to
conflict with a corrected draft. A create that resumes or retries from an
already verified intent repeats the check before that create. Render the
complete mapping comment with the serializer the later POST will use. Measure
every value already known exactly, in UTF-8 bytes after JSON escaping: the
marker, fences, visible note, `carrier`, `token`, draft title and hash,
`actor`, `kind`, `publication.journal`, comment IDs already returned, the
repository part of `issue`, and the `body` value, which is the publication
line exactly as the publisher renders it, two LF bytes and the reviewed body.
For a child these also include the anchor reference, set and session. Replace
each value not yet known with a placeholder of its proven maximum width; the
rendered size is the bound. Require a proven bound of at most 60,000 UTF-8
bytes before creating the roadmap or child. If it is larger or any part has no
proven maximum, stop before the intent and the create, keep the carrier open
and every existing target held, and report the refusal. When that refusal
comes after a verified intent already exists, leave the intent in place and
stop for reconciliation. Never truncate bodies, substitute hashes, split a
record or repeat a create to fit.

The not-yet-known values and the guarantee behind each maximum (checked
2026-11-08):

- The publisher-minted IDs, in `publication` and again in the publication
  line. `idd-publish-authoring-hold` mints a `target`, `set`, `session` and
  `token` for a roadmap, and only a `target` and `token` for a child, each as a
  fixed prefix (`target-`, `set-`, `session-`, `token-`) and one 36-character
  UUID, so the widths are 43, 40, 44 and 42 bytes. A roadmap's
  `publication.anchor` repeats its `target`. A child takes its anchor's real
  reference, set and session, which are known and measured exactly. A session
  whose publisher mints another shape verifies that publisher's own maximum
  widths; an unverified width is unproven.
- The issue number in `issue`. GitHub's GraphQL schema types `Issue.number` as
  `Int!`, a signed 32-bit integer, so it has at most 10 decimal digits. REST
  declares the number with no format, so REST alone proves no maximum.
- A comment ID not yet returned: the root intent's ID in a roadmap mapping, the
  child intent's ID in a child mapping. REST types an issue-comment `id` as
  `int64`, so it has at most 19 decimal digits.
- `body-sha256` is exactly 64 hexadecimal characters.

A dry run mints different IDs from the ones a later `--apply` mints, so its
identities are neither evidence for these widths nor preallocated publication
authority; never copy them into a record. A passing bound authorizes nothing
by itself: the create still needs the exact body/hash and journal binding, the
pre-create `pending` record, trusted append-only replay, the
original-generation release guard, and every other publication gate. The check
of the actual mapping before its POST stays as the backstop for metadata the
bound did not foresee and for an uncertain outcome. An unexpectedly oversized
actual mapping keeps that exact target under its hold with the carrier open
and its issue identity and journal evidence retained; report the bound and the
actual size, and treat a bound that proved too small as a defect in the check.

Trace cases for this rule (worked arithmetic, not an executable carrier parser
or an end-to-end suite):

1. Child, fitting intent, oversized mapping. In a canonical in-memory fixture,
   a 59,205-byte child body gave a 60,000-byte child intent, which fits, and a
   60,431-byte mapping once the publication line and fields were injected.
   The bound exceeds 60,000, so stop before the child intent and the child
   create; the roadmap and every existing target stay held.
2. Roadmap, fitting intent, oversized mapping. Let `D` and `S` be the escaped
   draft payload and shell body, `I` the intent's other bytes and `M` the
   mapping's other bytes (publication line and fields included). The intent is
   `D + S + I` and the mapping is `S + M`, so the mapping can be the larger
   only when `M > D + I`, for example a short draft and a large shell. In an
   illustrative fixture, `D = 100` and `S = 59,000` gave a 59,618-byte intent
   and a 60,246-byte mapping. Stop before the root intent and the roadmap
   create when `S + M` exceeds 60,000.
3. Boundary. A complete proven bound of 60,000 bytes allows the create; 60,001
   refuses it. This holds for both kinds.
4. Escapes and multibyte text. `"`, `\`, LF, CR, tab, backspace and form feed
   each cost two bytes (`\"`, `\\`, `\n`, `\r`, `\t`, `\b` and `\f`); any
   other control character costs six (`\u00XX`). U+3042 costs three UTF-8
   bytes raw, or six as its `\uXXXX` escape; U+1F600 costs four raw, or
   twelve as a surrogate-pair escape. Count what the serializer emits.
5. Unknown bound. An unverified publisher ID width, an unresolved anchor,
   journal or actor, or an unverified API width leaves the bound unproven.
   Stop before the intent and the create, even when every proven part is small.
6. A pass is not authority. A 59,000-byte bound with a missing `pending`
   journal record, a changed anchor owner generation or an unresolved earlier
   intent still refuses the create.
7. Unexpected oversize after create. If the actual mapping exceeds 60,000 bytes
   despite a passing bound, keep that exact target held, the carrier open and
   the evidence intact; do not truncate, split or repeat the create.

**Child intent replacement.** An exact-set resume gives the anchor a new owner
token and may give it a new session. A verified child intent that never led to a
create then pins a generation that is no longer current, and the conflicting
intent rule above would keep recovery held although nothing was published. A
verified, append-only replacement closes that gap and nothing else. It leaves
the child-intent shape above unchanged, so records already posted stay valid.
Post it like the other records: a direct JSON POST, the returned comment ID and
exact body verified, exactly the shown keys, and the 60,000-byte budget, with an
oversized replacement treated as an oversized intent that stops before the child
create. Before appending it, compute the pre-create mapping bound above for the
child mapping that its create will require, as for a child intent. A refused
bound or size leaves the lineage unchanged and stops this pass for
reconciliation, as that section says for any verified intent; a later pass may
append a replacement with a re-reviewed body whose bound and size fit, while
condition 1 holds; a refusal at the repeat check on a current head is a manual
hold. That section's traces about a changed owner generation or an unresolved
earlier intent refer to this lineage's head: a superseded child intent is
resolved, and a head whose owner is no longer current is replaced under this
rule.

````text
<!-- <marker-prefix>-authoring-carrier-child-intent-replacement: v1 -->
```json
{
  "carrier": "<owner>/<repo>#<number>",
  "token": "<opaque-recovery-token>",
  "intent-comment-id": 123,
  "roadmap-mapping-comment-id": 124,
  "replaces-comment-id": 125,
  "draft-title": "<exact carrier ### title>",
  "draft-sha256": "<64-lowercase-hex>",
  "anchor": "<owner>/<repo>#<number>",
  "anchor-owner": "<successor-anchor-owner-token>",
  "set": "<unchanged-anchor-set-id>",
  "session": "<successor-anchor-session-id>",
  "child-title": "<final reviewed child title>",
  "child-body": "<exact final reviewed child body before publication injection>",
  "child-sha256": "<64-lowercase-hex>",
  "actor": "<trusted-marker-actor>"
}
```
_Issue-authoring carrier child intent replacement. Do not edit or delete._
````

`replaces-comment-id` is a positive decimal JSON integer naming the child
intent or earlier replacement that this record supersedes; the replacement
never edits, hides or deletes that record. `anchor-owner` and `session` are
those of the anchor's current verified generation. `child-title`, `child-body`
and `child-sha256` are the final title and body, re-reviewed and re-linted
against the current default branch with that generation exactly as for a child
intent; they may differ from the superseded record's.

**Replacement lineage and replay.** The original child intent and its
replacements form one append-only lineage for one root intent. Lineage records
are carrier comments, posted and replayed from the carrier like every other
record in this section; a record posted anywhere else is not a lineage record. A
position compares server `createdAt`, then numeric comment ID, across issues, so
that the carrier's lineage records, the anchor's owner markers and journal
comments order deterministically against each other. Replay the lineage from the
original child intent in that order. First collapse exact duplicates in that
order: a record with the same actor and the same decoded fields as an earlier
lineage record, after every `replaces-comment-id` that names a collapsed
duplicate is resolved to that earliest ID, is ignored and reuses the earliest
verified ID, wherever it is positioned. Then each remaining replacement must
repeat the carrier, token, root `intent-comment-id`,
`roadmap-mapping-comment-id`, draft title and hash, anchor and set of the record
it replaces exactly, carry a `child-sha256` that recomputes from its
`child-body`, and name in `replaces-comment-id` the head of the lineage at that
point of the order. Its `anchor-owner` must differ from that head's and name a
generation that a trusted resume marker had already opened and that was the
anchor's current one when the replacement was posted. The last record is the
head. Wherever this contract refers to the child intent of this recovery path,
in a check, a publication or a mapping, including the re-anchor procedure and
the mapping template above, it means the head: only the head can authorize
`publish-authoring-hold --shape child`; a child mapping's
`child-intent-comment-id` names the head; the published title must equal the
head's `child-title`; the mapping's `body` must equal the publication line, two
LF bytes and the head's `child-body`; and the publication session must equal the
head's `session`. Superseded records stay as replay evidence and authorize
nothing.

These stop for reconciliation: a replacement that names an unknown record or a
record that is not the head at that point of the order, two different
replacements of one record, a replacement positioned after a journal comment
naming this anchor or set (other than the roadmap's own publication records,
defined in condition 3 below) or after a child mapping for the lineage, any
lineage record that fails a trust, edit and minimization, identity, hash or
owner-binding requirement above, and a replacement whose resume path fails
condition 2 below when that condition is evaluated at the replacement's own
position. A replacement never overrides another valid successor, which is a
head whose `anchor-owner` is still the anchor's current owner token, and it
never authorizes a second child. A stop here is the recovery hold: it keeps the
carrier open and every target held, appends no further lineage record, creates
no target, and never unhides, edits or deletes a record.

**When a replacement is allowed.** Append one only while holding the verified
carrier coordination claim and the anchor's current generation (you appended
its resume or re-verified it as this session's under the Stage 1 rules; a
generation of another session whose latest trusted marker is younger than
`issueAuthoring.authoringStaleAge` is live and stops), and only when all of
these hold:

1. The head is verified, no child mapping references any lineage record, and
   the head's `anchor-owner` is no longer the anchor's current owner token.
2. The change is an authorized exact-set resume. Replay the full paginated
   owner-marker log of the anchor (the markers posted on it that name it as
   `target`), read with GraphQL edit and minimization metadata (`lastEditedAt`,
   `isMinimized`, `minimizedReason`), because the REST comment list does not
   return them. At a replay position, every test of this condition reads only
   the markers positioned before the replacement, except the last-marker check
   that ends this condition. The path from the original child intent's
   `anchor-owner` to the current owner is not empty and every step of it is a
   trusted `mode=resume` marker for the same `anchor` and `set` whose
   `supersedes` names the owner token before it and that was posted past
   `issueAuthoring.authoringStaleAge` after the latest trusted marker of the
   generation it supersedes. Between a generation's opener and the resume that
   supersedes it there are only same-owner heartbeats (an exact duplicate of
   that opener is ignored), and no `release`, `release-guard` or
   `release-complete` marker appears on the path or after its last step. There
   is no competing generation winner: the first valid opener wins, and a losing
   opener (a resume, acquire or bootstrap marker) and the markers of its owner
   are ignored here. The current owner and its session are exactly the
   replacement's `anchor-owner` and `session`. No owner marker of the anchor
   whose `owner` is a superseded owner token (a `supersedes` field that names
   one does not count) is positioned after the resume marker that superseded
   that owner: that shows a live prior session and stops. A session ID that the
   resume reused does not distinguish the sessions, and condition 3 covers
   journal activity of any session. A label, a local log, an acquire or
   bootstrap marker, an untrusted resume, a resume before the stale age, or a
   different anchor or set is not that evidence. A marker that the
   hide-on-supersede step minimized as `outdated` counts exactly like a marker
   that was never minimized in every test of this condition, at a replay
   position too. An edited marker, a marker minimized for another reason, or a
   minimized last owner marker of the anchor's open generation (the winning
   generation that no later valid opener follows), read in the full log, stops,
   even when that marker was minimized as `outdated`.
3. Conclusive no-publication evidence. The publisher persists `state=pending` in
   the journal before it issues a child create and does not create when that
   write cannot be verified. So a complete replay of
   `issueAuthoring.journalIssue`, every journal listed in
   `issueAuthoring.retiredJournalIssues` and the journal that the roadmap
   mapping's `publication.journal` names that finds no comment naming this
   anchor or set (apart from the one exemption below) proves that the publisher
   had not reached a create for it when the scan was read, subject to the
   displaced-publisher window below. Read each journal, and the owner-marker
   scan below, with GraphQL edit and minimization metadata (`lastEditedAt`,
   `isMinimized`, `minimizedReason`): the REST list omits them, and `updated_at`
   also moves when the hide-on-supersede step minimizes a comment. A comment
   counts as found when its raw body contains this anchor's canonical reference
   (after the owner protocol's identity normalization, so a case variant still
   matches, and at a non-digit boundary, so a number that merely starts with the
   anchor's does not match) or this exact set ID anywhere, whatever its author,
   edit state, minimization or syntax, and so does a journal comment positioned
   after the lineage's original child intent that contains the exact marker name
   `<marker-prefix>-authoring-publication-intent:` or
   `<marker-prefix>-authoring-owner:` but does not parse. Untrusted, edited,
   minimized or malformed state never removes a comment from the scan and only
   adds a stop. A journal comment that was edited (non-null `lastEditedAt`) and
   is positioned after the lineage's original child intent counts as found
   whatever its current body names, because the edit may have removed the
   anchor, the set or every marker token. The only exemption is a parsed journal
   record of a trusted actor, never edited, that matches the roadmap's own
   publication tuple exactly (the target, anchor, set, session and token that
   the roadmap mapping records) in the `pending` or `member` state; one that the
   hide-on-supersede step minimized as `outdated` stays exempt, while a
   `cleanup` or `abandoned` record of that tuple is found and stops. That proof
   counts only together with every other requirement: the Stage 1 resume
   enumeration for the exact anchor and set (the anchor's `## Tracks` plus the
   repository-wide paginated owner-marker scan, which here counts a
   marker-shaped comment of any author, and a marker minimized as `outdated`,
   that names this anchor or set) finds no target other than the anchor, because
   a fresh recovery set holds that anchor and at most this one child; the
   carrier holds no `kind=child` mapping for the lineage (an edited, minimized
   or malformed mapping-shaped comment naming the token counts as found and
   stops) and no malformed or untrusted exact-token record; the carrier is still
   ready; the roadmap is open under the authoring hold with no active claim or
   linked pull request; the current-state checks that open the re-anchor
   procedure (source branch, claims, linked pull requests, duplicate or reuse
   candidates, conflicting issues or pull requests) pass again; and the source
   draft bytes still match the root intent.
4. The displaced session has expired. Identify it from the carrier's trusted
   claim markers as the holder of the coordination claim that preceded this
   session's claim, and require that claim to have been released by its own
   `unclaimed-by` marker, or to have been stale under `claimTiming.staleAge`
   when this session took the carrier over, with no `claimed-by` marker carrying
   its claim ID posted after this session's takeover claim or after its own
   `unclaimed-by` (read from the raw comments). A claim marker that the takeover
   step minimized as `outdated` counts like one that was never minimized; an
   edited marker, or one minimized for another reason, in the displaced chain
   stops recovery, as does a displaced session that cannot be identified from
   trusted markers or whose claim was neither released nor stale.

An incomplete enumeration stops. None of these alone is sufficient: a journal
`pending` record with `issue=none`, other than an exempt roadmap record, is the
uncertain-create shape and stops; an absent mapping, an absent search result,
an empty local log, and a recollection of what the interrupted session did
prove nothing. An exact search of issue and pull request titles and bodies for
the child's title, this set ID or this anchor reference can only stop recovery:
a hit stops, and a miss proves nothing. A hit on the roadmap, the carrier or a
target that a trusted mapping names is not a stop.

**Displaced publisher.** A journal scan proves only that no create had been
reached when it was read; it cannot prove that the displaced session has
stopped, so condition 4 takes that proof from the carrier's own claim history.
The publisher checks the anchor generation before its `pending` write and checks
it again only after its create (the anchor heartbeat and log replay that precede
`member`). A displaced session that is suspended inside one publisher call
between those points could therefore still create a second child after the final
re-check. Condition 4 bounds that window: this session holds the carrier
coordination claim only after the displaced holder released it or let it go
stale, so the suspension must have outlasted that claim, which is hours rather
than minutes for a session that heartbeats as required. A child created in the
window carries the displaced generation. It cannot reach `member`, because the
publisher's own anchor replay shows a changed owner, and the exactly-one-child
rule stops recovery as soon as its journal record shows a second candidate. That
child stays held and unmapped for a person to reconcile, and the lineage never
maps it. A publisher used for a child after a replacement must take the head's
owner, set and session as expected values, refuse any other generation, and
re-verify them after its `pending` write and immediately before its create;
until the helper does, running it is accepted only because condition 4 bounds
the window above and the checks of the next paragraph stand in for the expected
generation, and the helper change is separate work that this contract does not
implement.

**Replacement procedure.** Revalidate this session's own carrier coordination
claim immediately before any append, after the settle delay and immediately
before the child publisher runs, as the re-authoring procedure requires before
each mutation. When a verified replacement is already the head, its generation
is current and is this session's own (it appended that generation's resume or
re-verified it as this session's under the Stage 1 rules), and no create
followed it, append nothing: repeat the pre-create mapping bound and the
re-check below, then run the publisher. When the head's current generation was
opened by another session, resume the set and append a replacement under
conditions 1 to 4. Otherwise append the replacement, then verify the returned ID
and exact body. After `claim.verifySettleDelay`, repeat conditions 2 to 4 on
fresh complete reads together with the lineage replay, and repeat them once more
immediately before running the child publisher. A comment found under condition
3, an owner-log record that changes the current generation, a later owner marker
carrying a superseded owner token, a later `claimed-by` marker of the displaced
claim, or a takeover of the carrier claim by another session voids the
replacement. A void stops this pass under the recovery hold. Publication
evidence can never be followed by another replacement, because condition 3 keeps
failing. When the only cause is a further resume, the voided record stays the
head, and a later pass may append a replacement that names it once conditions 1
to 4 hold again. Only a verified replacement that passes this re-check permits
the first run of `publish-authoring-hold --shape child --anchor <roadmap>`. The
helper reads the anchor's generation itself and takes no expected generation, so
this session performs the existing owner, set and session checks against the
head itself: it reads the anchor log immediately before the run and requires the
current owner, set and session to equal the head's, and after the run it
requires the anchor log to show the same owner, set and session and the created
child's publication line to carry the head's anchor, set and session, and the
journal to show exactly this run's publication tuple for this anchor and set and
no other candidate, before it relies on the child. A mismatch stops recovery
with that child held and unmapped. After publication, append and verify the
`kind=child` mapping as above, naming the head.

An inconclusive replacement append or read-back stops before the child create.
Retain the exact attempted record and any returned comment ID, keep the carrier
open and every target held, and reconcile the live paginated carrier log, the
journal and recent issue history before retrying. Reuse the earliest exact
verified replacement rather than posting a duplicate, and post a different
record for the same predecessor only after reconciliation proves that the first
attempt is absent. An inconclusive child publication keeps the carrier and
targets held and preserves the returned issue identities and journal evidence
under the existing no-repeat-create rules. It needs reconciliation before any
retry. A retry then follows those rules alone, under the unchanged head while
its owner generation is still current. Once another resume changes that
generation the head cannot publish and condition 3 blocks every further
replacement, because the attempt left a journal comment: that case is a manual
hold for a person.

**Replacement traces.** Records are named by role, in server order: `A` is the
root intent, `B` the roadmap mapping, and `C` the child intent, which pins
`anchor-owner` O0 and `session` S0. Every hold below is the recovery hold
defined above: no replacement is appended and no create is issued.

- Permitted. The carrier's claim history identifies the previous coordination
  claim holder, whose claim was released or stale when this session took over,
  with no later `claimed-by` marker of it. The anchor log then shows one trusted
  resume marker (owner O1, session S1, `supersedes` O0), posted past the stale
  age, for the same anchor and set, with no release-family marker and no later
  owner marker of O0. Journal replay finds no comment for this anchor or set
  beyond the roadmap's own publication records, the resume enumeration finds
  only the anchor, no child mapping exists, the carrier is ready, the roadmap is
  open and held without a claim, and the draft bytes still match `A`. One
  replacement `D` (`replaces-comment-id` naming `C`, `anchor-owner` O1,
  `session` S1, source draft, anchor and set unchanged) is appended and
  verified, passes the re-check, and the child is published once; its mapping
  names `D`.
- Reuse. An exact duplicate of `D` is ignored and reuses `D`; it is neither a
  second head nor a fork.
- Hold, existing child. A journal comment beyond the exempt roadmap records, an
  owner marker naming this anchor or set whose target is not the anchor, or a
  `## Tracks` entry for this anchor or set shows a child, or a `kind=child`
  mapping references any lineage record (`C` or `D`). A child exists or may
  exist, so only the existing mapping recovery, through its own rules, may
  record one.
- Hold, uncertain create or journal. The journal holds any comment for this
  anchor or set beyond the exempt roadmap records: `pending` with
  `issue=none`, `cleanup`, `abandoned`, or a comment that is untrusted, edited,
  minimized (other than an exempt roadmap record) or malformed. Or a page of
  any enumeration is missing. That is not
  no-publication evidence.
- Hold, absence alone. Only an empty search result, a missing mapping, or a
  `pending` record with `issue=none` (other than an exempt roadmap record) is
  available.
- Hold, changed binding. The source draft hash differs from `A`, the anchor
  differs, or the set differs (for example a fresh acquisition after
  `release-complete`).
- Hold, untrusted record. `A`, `B`, `C` or `D` is edited, minimized, malformed,
  has an `actor` that differs from its API author, or has an actor whose
  durable trust cannot be re-evaluated.
- Hold, forked or ambiguous lineage. After exact duplicates collapse, two
  different replacements name `C`, one names a non-head or an unknown record,
  or a second original child intent exists for the root intent. A head whose
  `anchor-owner` is still current is another valid successor, so a new
  replacement stops; a head whose owner is no longer current is not.
- Hold, unauthorized resume. The owner changed without a trusted `mode=resume`
  marker that names the owner before it, the resume came before the stale age,
  a `release`, `release-guard` or `release-complete` marker appears on the path
  or after it, or an owner marker of a superseded owner follows the resume.
- Hold, displaced session not expired. The carrier's claim history does not
  identify the displaced session, or its claim was neither released nor stale
  when this session took the carrier over, or it posted a `claimed-by` marker
  after that.
- Hold, inconclusive outcome. The POST or read-back of `D` is uncertain, or the
  child create after `D` is: retain the evidence as above and create nothing.

The unused-intent continuity gap was identified on 2026-11-07 during PR
`#5100` review and tracked in issue `#5106` (preventive; no observed incident
yet).

The record-format and uncertain-intent gaps, including source/child binding,
journal identity, and serialized record size, were identified on 2026-11-07
during PR `#5074`
and PR `#5100` review and tracked in
[issue `#5085`](https://github.com/kurone-kito/idd-skill/issues/5085)
(preventive; no observed incident yet). The mapping-budget gap was identified
on 2026-11-08 during PR `#5100` review and tracked in issue `#5110`
(preventive; no publication failure was observed).

**Records.** Once the carrier exists, local draft files are disposable; the
carrier is the record.

## Publication boundary

Publishing a `ready`, `needs-decision`, or `blocked-by-human` body under
the authoring hold does not need a separate user approval once it
passes the completed-draft adversarial review and then the mechanical
`audit-authored-issue` gate — see
[Authoring hold and release](#authoring-hold-and-release) above for the
full two-stage contract. A reviewed draft that cannot be published that way
is published as a [draft carrier](#draft-carrier) instead, and ends in local
files only in the cases that section lists. Removing the authoring label and
starting the IDD execution loop both require the user's explicit hold-release
request, except the narrow defer-source auto-release exception and the
standing release approval for a single self-anchor target documented in
[Authoring hold and release](#authoring-hold-and-release) above; nothing else
authorizes either. The carrier creation-hold exception and the confirmation
creation-hold exception in that section remove only the creation hold of a
carrier or a confirmation issue and authorize no execution.

[issue-authoring-review-input-schema]: https://kurone-kito.github.io/idd-skill/schemas/issue-authoring-review-input.schema.json
