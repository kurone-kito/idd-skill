---
type: design
title: IDD — Design Rationale and Maintainer Notes
description: Collects maintainer-facing rationale for why IDD phase rules exist as they do, organized by phase file.
tags: [design-rationale, maintainer-notes]
---

# IDD — Design Rationale and Maintainer Notes

This document collects maintainer-facing rationale, diagnostics, and
narrative justifications that explain _why_ IDD phase rules exist as
they do. The rules themselves stay in
`.github/instructions/*.instructions.md`; this file is the place to
record the context that helps future maintainers evaluate edits to
those rules without bloating the auto-loaded instruction surface.

Each section corresponds to one phase file. Add new rationale entries
under the matching phase heading. Behavior-changing constraints
(fail-closed defaults, claim revalidation, marker authority) must
remain in the instruction files.

## Discover

### A0-O roadmap-first fallback triggers

The `roadmap-first` A0-O fallback originally fired only when **zero
candidates reached A3.5** (trigger (a)) — A2 found no open execution
leaves, or A3 filtered them all out as blocked. But a candidate can reach
A3.5 and still be unworkable: the workshop leaves #553 (which runs a real
external deployment) and #611 (a "published" convergence checkpoint)
pass A3 readiness and A3.5 (the owner self-approves), then fail the A4
viability gate (Autonomous completion). Because they reached A3.5, the
original trigger stayed suppressed, so A4 stopped with "no viable
issue" and never fell back to A0-O even when claimable orphan issues
existed — forcing an operator opt-in every loop. The same shadowing
occurred when A4 Step 1.5 eliminated the last A3.5-startable candidate.

Trigger (b) closes that gap: the fallback also fires when the roadmap
path yields no viable, startable, unclaimed candidate because A4
Step 1 viability discards them all or Step 1.5 eliminates the last.
Three guards keep it safe:

- **Approval hold precedence.** A non-empty A3.5 approval-needed
  bucket is not a true zero; the fallback fires on viability/claim
  exhaustion only, never on the approval hold, so it never re-scopes
  around the approval gate.
- **True zero only.** It fires only when no viable, startable,
  unclaimed roadmap candidate remains — never when A4 discards some
  candidates but keeps others.
- **At most once per pass.** A0-O runs at most once as the
  roadmap-first fallback per Discover pass. Once spent (via trigger
  (a), (b), (c), or (d)), any later A4 Step 1 / Step 1.5 exhaustion —
  reachable after trigger (b) or (d), once either one's own A0-O run
  yields orphan candidates that later fail A4 — reports and stops (not
  an abort) without re-entering A0-O. A **trigger (a)** or **trigger (c)** A0-O
  run that finds no orphan routes to the A3 decision tree (both paths
  genuinely empty); a **trigger (b)** or **trigger (d)** one reports
  and stops instead — (b) because roadmap candidates reached A4, an
  exhaustion the A3 tree's A2/A3-empty cases do not describe; (d)
  because A1.5 already reported its own specific blocker, which the A3
  tree's generic wording would misdescribe or duplicate. This prevents
  an A1 ↔ A0-O or A4 ↔ A0-O loop.

When **trigger (a)** (zero A3.5-reaching candidates) and the orphan
fallback both yield nothing, discovery lands in the A3 decision tree,
exactly as the zero-reach-A3.5 case did before. **Trigger (b)** instead
reports and stops (not an abort): roadmap candidates reached A4, so the
A3 tree's A2/A3-empty reports would misdescribe the exhaustion.
Triggers (a) and (b) are scoped to roadmap traversal (A2→A3→A4) — the
A0-T explicit-target gate keeps its own no-fallback stop.

**Trigger (c)** closes a third gap, one step earlier than (a)/(b):
triggers (a) and (b) both presuppose A1 already found a roadmap to
traverse. When A1 itself finds **zero open roadmap issues** — not "the
roadmap's graph is exhausted" but "no roadmap exists at all" — the
original text still hard-aborted immediately, even though
`roadmap-first`'s whole purpose is to fall back to orphan work when
roadmap work runs dry. This surfaced live on 2026-07-18: roadmap #1445
closed after its last tracked issue (#1501) shipped, leaving zero open
roadmaps; Discover correctly identified A1's documented abort condition
and stopped — a harder stop than (a)/(b) impose for what is, from an
operator's perspective, the same underlying situation (no roadmap work
available right now).

Trigger (c) fires at A1, before A1.5/A2/A3 ever run. Like trigger (a),
an A0-O run it invokes that finds no orphan candidates routes to
the A3 decision tree — the **true zero** and **at most once** guards
above apply unchanged. The **approval hold precedence** guard doesn't apply
to trigger (c) the same way: only the roadmap-side A3.5 pass is
absent, since there is no roadmap candidate for it to run on — A0-O's
own A3.5 pass on any orphan candidates it finds still runs and can
still produce its own approval-needed bucket. Because
(a)/(b) require A1 to have found a roadmap and (c) requires it to have
found none, triggers (a)/(b)/(c) are mutually exclusive within one
Discover pass — so "at most once per pass" already held across all
three before trigger (d) below extends the same property to a fourth.

**Trigger (d)** closes a fourth gap, this one downstream of A1 but
upstream of A2. `idd-roadmap-audit.instructions.md`'s A1.5 (Audit
completed roadmaps) can itself stop before A2 for two human-input
outcomes — the roadmap-level blocked-by-human/needs-decision label
check, and the "Non-autonomous gaps found" outcome — and both stopped
unconditionally, with no `roadmap-first` fallback at all. Under
`roadmap-first`, when either fires, A1 has already found a roadmap (so
trigger (c) cannot fire) and A2 never runs (so triggers (a)/(b), which
both presuppose A2 ran, cannot fire either) — the whole Discover pass
simply stopped even when unrelated, claimable orphan issues existed in
the repository, the exact situation `roadmap-first` exists to avoid.
Trigger (d) fires strictly between A1 and A2 — after A1 finds a
roadmap, before A2 ever runs — which is disjoint by construction from
trigger (c) (A1 finds zero roadmaps) and from triggers (a)/(b) (both
presuppose A2 already ran): all four triggers remain mutually
exclusive within one Discover pass, and "at most once per pass"
continues to hold automatically. Trigger (d) is scoped to A1.5's
outcome reached via the normal A1 roadmap-selection path only — never
A0-T's own scoped A1.5 invocation, which already governs its own
outcome unconditionally and with no fallback. Preventive; no observed
incident yet — #3090 identified the gap by inspection of A1.5's two
stop outcomes against the triggers already defined here, not from a
reproduced session that actually hit the stop.

The `orphan-first` symmetric case — orphan candidates all failing A4,
which would fall back to the roadmap path — is a separate concern and
out of scope here.

### A3 — Diagnostic: all candidates blocked by an open roadmap

When the A3 decision tree reports zero ready-to-start candidates and
every candidate is blocked by an
`<!-- idd-skill-blocked-by: X -->` marker that points to an open
roadmap, the markers may be misused as grouping tags. Sub-tasks that
run while the roadmap is open belong in the task list
(`- [ ] #NNN`); the `blocked-by` marker is reserved for issues that
must wait for a separate roadmap to close first. Treat this pattern
as a likely authoring defect, not a real dependency stall.

### A4 Step 1.5 — Rationale: active-claim pre-scan

Active-claim pre-scans eliminate known collisions deterministically
and reduce wasted claim-post-recheck cycles, improving scale-out
efficiency when multiple sessions start simultaneously. Without the
pre-scan, parallel sessions all claim the lowest-numbered viable
candidate at the same second, then race the same-second tie-break;
the pre-scan moves the resolution earlier in the pipeline so most
sessions never touch the same issue.

**Own-orphaned-claim near miss (#3322).** Observed 2026-09-23/24 in a
public adopter run (`kurone-kito/vpm`, field-feedback gist round 40): a
session's own Discover pass read its own orphaned claim's `claimed-by`
comment as a non-stale foreign claim and moved on to the next
candidate, per the pre-scan rule above, exactly as the rule is
designed to behave for two genuinely different sessions. Only a
follow-up review of the transcript caught it; a manual
`claim-lock.mjs --read-tokens` check found a recorded token matching
the "foreign" claim-id, prompting the operator to resume it correctly
by hand.

The fix checks `idd-claim.instructions.md`'s `--read-tokens` form
against Discover's **own current cwd** — the primary worktree, since
Discover has no per-issue implementation worktree of its own yet —
never an explicit different worktree's path, so it needs no exception
to the existing `--read-tokens` scope contract (`claim-lock.mts`'s own
"Scope of the ownership proof" header comment, #2879 review, Codex P1;
`docs/idd-helper-scripts.md`'s matching note). A fresh `A5` claim
always records its token into the primary worktree's admin directory
before any sibling worktree exists, so this check reaches the same
recovery evidence the original incident found by hand, without probing
a worktree Discover isn't running from. That same header comment is
also explicit that a hit is corroborating bootstrap evidence only, not
sole proof of current-session ownership by itself — under this
repository's heavy-concurrency dogfooding, a different, still-live
sibling session's own A5 claim can leave an indistinguishable record
at that same shared path. Step 1.5's check therefore does **not**
conclude ownership from `present: true` and adopt the recorded pair
outright; it only stops Step 1.5 from silently discarding the
candidate as an ordinary foreign claim, and routes it to
`idd-resume.instructions.md` instead. Resume Step 0 sends a
non-owned active claim with no forced-handoff evidence to
`idd-resume-stall.instructions.md` before Step 1, so this route
does not finish ownership by itself. A refusal there is not a
terminal end of Discover: the candidate stays ineligible and
Step 1.5 keeps scanning.

The later owner check passes this session's persisted `--agent-id` and
compares it with the trusted marker; the marker is comparison evidence, not
caller identity. If a session-qualified marker has no matching
session-local ID, the check fails closed. The `resume-claim-routing`
compatibility path may omit `--agent-id` only for an active pre-`#4936`
claim whose trusted marker has the legacy bare family ID. The exact locally
recorded claim-id must still match the trusted marker, and each route
applies the owner checks available for it. Issue `#5000` records the runtime
change that fails closed when a session-qualified claim omits its ID
(preventive; no observed incident yet).

This finding is upstream of the related `#3273` (Resume Step 1 not
threading an already-known claim-id through to
`resume-claim-routing.mjs`) and `#3274` (operator recovery for a
stale/released claim whose local worktree is still occupied): a
session with zero memory of its own claim, encountered during
Discover's candidate filtering, before Resume is ever entered at all.
`#3273`'s own gap is that Resume Step 0 stalls before Step 1
unless the session already holds a verified claim-id. Passing the
probe's claim-id through that entry stays in `#3273`, not this
change.

### A4 Step 2 — Rationale: concurrent-selection desync

A4 Step 1.5 (active-claim pre-scan) and A5(e) (collision detection plus
same-second tie-break) only resolve a selection collision **reactively**:
a losing session has already posted its claim and snapshot, then re-enters
Discover and — because Step 2's tie-break is the fully deterministic
lowest-issue-number — **re-collides** on the next candidate. Observed in a
multi-session run as a 3-way race on one score-5 issue whose two losers
then re-collided on the next lowest number.

The opt-in `discover.selectionDesync: session-offset` knob adds a
**proactive** desync: within a single highest-score tie band it picks the
entry at `selectDesyncedIndex(session-token, band-size)` (a pure
`hash(session-token) mod band-size`) instead of always index 0, spreading
concurrent sessions across _different_ eligible issues up front.

`session-token` must be a per-session-unique value, never merely the
bare `{agent-id}` from the pre-#4936 contract. When issue #1694
identified this gap, `idd-overview-core.instructions.md` allowed
`{agent-id}` to be shared across concurrent sessions of the same agent
type and only recommended, but did not require, a unique session suffix.
Issue #4936 later required session-qualified IDs for new claims. The
pre-rule bare-ID failure remains a useful historical case: sessions that
follow that old definition literally and use the bare ID as their token
hash to the same index and converge on the same issue — the same
converge-and-collide shape as the 3-way race above. This specific
bare-agent-id collapse is preventive; no observed incident yet — #1694
identified it by inspection of the two files' definitions, not from a
collision that already happened. `idd-discover.instructions.md` closes
the gap by requiring the session-suffixed `{agent-id}` or, when the
agent-id carries no unique component, a session-local fallback token
generated once at Discover entry and reused for the session — with
enough entropy
(random or UUID-derived) to stay distinct across sessions launched at
the same moment, since a bare timestamp alone would not.

It is off by default and reorders **only within** a same-score tie band so
the documented score-then-lowest-number ranking is the unchanged single-
session and fallback behavior. The load-bearing invariant is that the
branch name (`issue/<n>-<slug>`) derives from the issue, not selection
order, so spreading sessions across different issues never breaks the
same-issue branch convergence that A5(e) and the `branch-name` helper rely
on. The desync never crosses score bands and never bypasses the A4.5/A5
gates; the in-band offset function is replaceable without affecting these
invariants.

### A4 Step 2 — Rationale: milestone-scope preference

A GitHub milestone groups scope for a release (e.g. `v0.8.0`) purely as
human-facing material; Discover never read it before
kurone-kito/idd-skill#2340. A4 Step 2
already ranks by suitability score, then the optional concurrent-selection
desync, then the effort hint — none of which prefer the work a release is
actually waiting on, so concurrent autopilot sessions drain the backlog
issue-by-issue with no way to converge on a milestone's scope first. An
operator's only lever was re-explaining the priority to every session by
hand.

`discover.milestoneScope` (optional string; unset means off) closes that
gap the same way `selectionDesync` and the effort hint do: a **soft**,
same-score-band-only preference, never a gate. When set, a candidate whose
**OPEN** milestone title equals the configured value sorts ahead of other
candidates in the same suitability-score tie band, positioned after
selection-desync (session spread stays available even within a
milestone-preferred set) and before the effort hint (release intent
outranks size preference, but both still apply only inside one band).

The preference is symmetric-neutral by construction: an unset or empty
`discover.milestoneScope`, a candidate with no milestone, a **closed**
milestone, or a missing `milestone` field from the API all collapse to
the same "no preference" case, so a partial or stale read never
silently misroutes a candidate — it just falls through to the
pre-existing effort/issue-number order. Closed milestones are
deliberately excluded (not merely ranked lower) so a candidate never
keeps sorting ahead of its band after its release has already shipped.
`discover-roadmap-graph` and `discover-orphan-filter` surface the
resolved `milestone` title in their own outputs so the ranking input is
visible evidence, not a value an agent has to re-fetch to audit a pick.

### A4 — Scored-vs-unscored floor tie-breaker: what still ties afterward

Moved from the Discover phase file to keep the capped instruction
surface lean. After the scored-vs-unscored floor tie-breaker resolves
the mixed case, the remaining tie-breakers (concurrent-selection
desync, effort hint, lowest issue number) still apply in unchanged
relative order — for example, between two genuinely-scored candidates,
or between two unscored candidates when no genuinely-scored one is
present at that value.

## Claim resolution

### Forced-handoff strictness: strict resume vs. lenient relay-merge

Both the resume-routing read (`evaluateResumeClaimRouting` in
`resume-claim-routing.mts`) and the pre-merge write-gate
(`summarizeClaimValidation` in `protocol-helpers.mts`) resolve the active claim
through the **single** shared `resolveActiveClaim`, so there is no forked
claim-state logic. They deliberately pass **different** forced-handoff options,
and that difference is intentional policy, not drift:

- **Resume routing is strict on the author binding.** It sets
  `requireAuthorMatchesForcedBy: true` (rule 7's author/`forcedBy` binding), so
  it blocks the same-identity self-signed hijack. Since
  kurone-kito/idd-skill#3871 it also applies the merge gate's first-commit time
  to an issue-only handoff that targets a PR-backed claim: honored only when the
  handoff predates the first commit of the open PR (the earliest one, when
  several back the claim).
- **The merge write-gate is lenient.** It leaves `requireAuthorMatchesForcedBy`
  at its off default and passes `prFirstCommitAt`, applying the Part-B allowance
  (kurone-kito/idd-skill#1058, an issue-only handoff predating the PR). The
  merge gate re-validates an _already-verified_ session and must tolerate a
  maintainer-authorized handoff relayed by a separate automation actor;
  authorization then rests on `isAuthorizedForcedHandoff` alone. The
  external-check waiver (`resolveLinkedIssueCandidates` in
  `external-check-waiver.mts`) is one of these lenient merge-side callers and
  passes `prFirstCommitAt` too (kurone-kito/idd-skill#3675: without it a
  successor of an issue-only handoff could not use the waiver on its own PR,
  observed 2026-09-30 in a private adopter). The marker planner calls the same
  `resolveHelperActiveClaim` without it on purpose, so its PR-scoped replay
  keeps rejecting an issue-only marker.

Because the two callers apply different strictness, they can return **different
verdicts for the same corrected-handoff state** — resume may report
`already_owned` while the merge gate reports `claimLost`. For a displaced
session whose handoff was relayed by an account other than its approver, this
is expected: Resume, the strict side, still sees the displaced session as
owner, while the merge gate sees the successor. In general the verdicts answer
different questions (may I take over? vs. does this verified session still own
the write?).

The split is kept intentionally (see kurone-kito/idd-skill#1155): the structural
risk the adopter raised — two divergent resolvers — is already removed by the
shared `resolveActiveClaim`, and forcing both sides strict would break the
legitimate relay use-case. Any future change here must preserve the single
resolver (do not fork `resolveActiveClaim`) and the resume-side
self-signed-hijack block.

**Failed linked-PR lookup on the resume side (kurone-kito/idd-skill#3276).**
Resume routing's own PR-backed-claim detection
(`fetchOpenLinkedPrReferences`) used the unpaginated, fail-open
`getConnectedPullRequestEventsSingle`, whose GitHub adapter swallows every
lookup error and returns an empty event list — indistinguishable from "no
connected PR." Combined with `buildForcedHandoffEnableGate`'s
`expectedLinkedPrReferences.size === 0` shortcut, a transient lookup
failure could silently honor an `issue-only` forced handoff against a claim
a PR actually backs, the exact case the strictness split above exists to
reject. The fix moved the lookup to the already-throwing paginated
`getConnectedPullRequestEventsPage` and threads an explicit
`linkedPrLookupFailed` flag through resume routing's own gate: a failed
lookup now rejects an `issue-only` handoff as "PR state unknown" (fail
closed) instead of the prior fail-open behavior, and neither side of a
handoff blocked this way (the displaced original owner's `oldClaimId` nor
the would-be successor's `newClaimId`) may read a `--claim-id` check as an
ordinary claim-state outcome — both route to an explicit `stop` with a
dedicated `forced-handoff-linked-pr-lookup-failed` reason, for as long as
the rejected marker's `oldClaimId` still names the current active claim
(re-derived live on every `--claim-id` check, not a one-time flag —
`evaluateResumeClaimRouting`, `src/scripts/resume-claim-routing.mts:459-466`).
A later, unrelated claim transition makes that historical marker no longer
a live match, so it stops applying; a genuine takeover still reaches
`already-claimed` → `stale-reclaimable` via `--fresh-claim-gate` and a
freshly minted claim-id, which the override never touches. Scoped to
`issue-only` handoffs only, matching the Groom hearing decision that
introduced it: `buildForcedHandoffEnabledGate`'s wrapper delegates an
`issue-plus-pr` handoff straight to the pre-existing shared gate
regardless of `linkedPrLookupFailed`, so its behavior is unchanged. The
merge-side `summarizeClaimValidation` path (and its `prFirstCommitAt`
Part-B allowance above) never shared this lookup either, and is untouched
by this fix.

**Linked-PR detection and the first-commit time (kurone-kito/idd-skill#3871).**
Resume's PR-backed-claim detection now reads two provider signals and takes
their union: the connected timeline (a manual Development link, a
`CONNECTED_EVENT` reconciled against `DISCONNECTED_EVENT`) and the closing
references (an open pull request of this repository whose body closes the issue
with a closing keyword, which produces no `ConnectedEvent`). Before this change
Resume could not see the second kind and honored an issue-only handoff that the
merge gate then refused. One limit remains: GitHub processes a closing keyword
only for a pull request that targets the repository's default branch, so a
repository whose pull requests target a `developmentBranch` gets no closing
reference and stays exposed on the Resume side. Resume now applies the same
first-commit time rule as the merge gate, and a time that cannot be read rejects
the handoff. This overturns the time half of the note recorded under
kurone-kito/idd-skill#1155 (that the allowance is "applied by pre-merge but not
by resume routing"); the author binding of kurone-kito/idd-skill#1155
(`requireAuthorMatchesForcedBy`) is unchanged.

The first-commit time keeps coming from git committer dates, falling back to
the author date when a commit has no committer date. That reading has a limit:
a history rewrite, or a hand-set `GIT_COMMITTER_DATE`, can move the
first-commit time, so the merge gate still relies on CI and review, not on the
committer date alone. No incident has been observed, so the limit is recorded
rather than fixed. Binding the handoff to commit SHAs, and a GitHub-recorded
first-seen time, were considered and not taken; whether the GitHub API exposes
a first-seen time per commit stays an open question for a later issue.

### Activation-nonce: why a separate marker, and what stays deferred

kurone-kito/idd-skill#1480 found a verified near-miss: two independent
sessions can both adopt-verbatim the identical forced-handoff sticky
successor pair and both pass every `claim-id`-based check identically,
because nothing is posted at adopt-verbatim time to distinguish "the
session that legitimately adopted this pair" from "a second session that
also adopted it." kurone-kito/idd-skill#1522 closes that gap with a
standalone `activation-nonce` marker (`idd-claim.instructions.md`)
rather than a new field on `claimed-by`: adopt-verbatim posts no
`claimed-by` at all, so a field living inside `claimed-by`'s body could
never appear on the one path that motivates the mechanism. The winner rule
— lexicographically earliest `{nonce}` among however many trusted markers
exist for a `{claim-id}` — is a pure function of the observed nonce set
(mirroring the existing `{claim-id}` same-second tie-break), so two
colliding sessions compute the identical winner independently, with no
"both back off" livelock.

**Scope for #1522**: the issue's acceptance criteria name the **Claim
revalidation gate** (`idd-overview-core.instructions.md`) as the enforcement
point, and that gate is fully wired: it fires before any mutating step for a
live session holding its own posted nonce, and — since adopt-verbatim posts
no `claimed-by` and so never enters _Claim verification_ at all — the
adopt-verbatim paragraph in `idd-claim.instructions.md` carries its own
inline verify-then-compare instruction, the one path #1480 actually
exercises. Beyond the AC's letter, `evaluateResumeClaimRouting`
(`resume-claim-routing.mts`) also accepts `--claim-id`, `--nonce`, and
`--worktree`, and is unit-tested. kurone-kito/idd-skill#3273 wired the
documented Resume Step 1 invocation, in both the standard
(`idd-resume.instructions.md`) and lite
(`lite/idd-resume-lite.instructions.md`) profiles, to thread
`--claim-id` whenever this session already recorded and verified one,
plus `--nonce` when this session also recorded one for that same
claim-id, and `--worktree` once the B1 worktree exists, so the helper
reads independent owner evidence instead of treating a bare re-fetch
as a live competitor. Cold recovery
(kurone-kito/idd-skill#1529) still fail-closes: a resume that holds no
local nonce treats 2+ trusted activation-nonce markers for the active
claim-id as `disputed`/`stop` rather than guessing an owner.
The merge write-gate half landed separately: `summarizeClaimValidation`
(`protocol-helpers.mts`) now shares the same `findActivationNonceWinner`
primitive via `pre-merge-readiness.mjs`'s `--nonce` flag
(kurone-kito/idd-skill#1528), closing the one AC-adjacent surface #1522
deliberately deferred. The instruction-level half landed separately too:
`idd-pre-merge.instructions.md`'s F2 now instructs the session to pass
its own locally-recorded activation-nonce as `--nonce` when invoking the
readiness collector (kurone-kito/idd-skill#1615), so the merge-time
write-gate's comparison is no longer a documented-but-unreachable
no-op.

### Wrong-branch commit recovery: cherry-pick, never force-push

kurone-kito/idd-skill#815 named the risk directly: parallel worktrees
let a `git switch` move a checkout out from under another run, so a
commit lands on the wrong branch — typically the primary worktree's
`{default-branch}`, or another issue's branch. The Claim revalidation gate in
`idd-overview-core.instructions.md` keeps the mechanical steps to a
one-line pointer to stay inside its byte budget
(kurone-kito/idd-skill#1525); this page owns the full procedure.

Recover by **cherry-picking** the misplaced commit onto the correct
issue branch (in its own sibling worktree), then restoring the
contaminated branch:

- **Unpushed** contaminated branch (typically the primary worktree's
  `{default-branch}`): `git reset --hard` it back to its upstream.
- **Already pushed or shared**: do **not** `git reset --hard` then
  force-push to erase the misplaced commit — that is the forbidden
  force-push. Instead `git revert` the misplaced change, or let the
  operator evacuate the branch.

Either way, preserve that branch's real history and move only the
misplaced commit. `scripts/idd-doctor.mjs` warns on the same
primary-worktree-HEAD symptom this gate catches at mutation time.

### Claim release has no compare-and-swap: deferred (2026-08-13)

While resolving kurone-kito/idd-skill#1985 (PR kurone-kito/idd-skill#1993's
"Operator-present release" recovery path), round 6 review found that the
claim-marker protocol has no atomic compare-and-swap for releasing a
claim: `idd-claim.instructions.md`'s Claim-state parsing rule 5 releases
a claim via `unclaimed-by` on an exact `{agent-id}`/`{claim-id}` match
alone, with no check on whether the releasing session's belief ("no
later claimant activity") is still true at write time (preventive; no
observed incident yet). The maintainer accepted this as a documented,
bounded residual risk for kurone-kito/idd-skill#1985 specifically —
blast radius already limited
by the pre-existing claim revalidation gate, since a session that loses
its claim mid-window detects it on its own next required pre-mutation
check and stops, making this a detectable lost-claim event rather than
silent double-ownership. kurone-kito/idd-skill#2000 recorded the broader
protocol-level question that decision deliberately left open: should the
claim-marker protocol close this gap generally, beyond that one path?

**What "true CAS" would actually require.** Two GitHub-native mechanisms
give genuine atomic compare-and-swap, and both were considered and
rejected rather than being unavailable:

- **Non-force git ref updates** (e.g. `refs/idd/claims/issue-N`) — a ref
  update only succeeds as a fast-forward of its current value, which is
  real CAS with zero external infrastructure. Rejected because it
  abandons the append-only, human-readable, trusted-actor comment ledger
  the entire IDD claim/audit/trust model is built on.
- **GitHub Actions concurrency groups** — routing claim mutations through
  a per-issue-serialized dispatched workflow gives real mutual exclusion.
  Rejected on added latency, a hard dependency on Actions, and
  incompatibility with the `instructions-only` helper profile, which by
  design requires no workflow at all.

Neither is impossible — both trade away a load-bearing IDD design
property (portability, comment-ledger auditability, or
infrastructure-free operation) that this repository has consistently
protected elsewhere.

**What's actually achievable without new infrastructure.** The claim
protocol already has a self-healing, re-derivable consistency check for
the _take_ side: Claim-state parsing rule 4 re-evaluates whether a
superseded claim was genuinely stale **at the new comment's own
`created_at`**, from the live comment timeline — not from whatever the
superseding session believed when it decided to act. If a heartbeat
lands between a session's stale-check read and its takeover post,
replaying the timeline correctly invalidates the takeover. This is
optimistic concurrency with post-hoc detection, not true atomicity, but
it is genuinely self-healing. The _release_ side (rule 5) has no
equivalent: it is a bare identity match with no timeline-derived
liveness predicate. The parser-level fix would mirror rule 4's pattern
for releases — e.g. an `unclaimed-by` variant that embeds the timestamp
of the pause-evidence comment it is anchored to, honored only if no
trusted claimant activity has a `created_at` between that anchor and the
release event itself, re-derivable by any future parser exactly like
rule 4's staleness check already is. This would need a **new sibling
marker type** alongside the existing `unclaimed-by`, not a field added
to that same token: the existing token is parsed by a strict whole-body
anchor regex requiring exactly its current fields and nothing else, so
every existing (and every not-yet-upgraded) parser would read an
extended token as malformed and silently lose the release event. A new
sibling type keeps old parsers on today's accepted-risk behavior while
letting new parsers apply the stronger check.

**Coverage is inherently partial either way.** Even with the parser
extension, only comment-visible activity (heartbeats, comments, reviews)
is re-derivable from the timeline. The Operator-present release path's
own prose predicate also considers branch/PR movement, which a
comment-timeline parser cannot see. Rule 4's existing stale-clock has the
identical limitation today (only heartbeats refresh it, not pushes), so
this would be consistent with the existing design rather than a new gap
— but it means even the "real" fix would not fully close the class of
race the round-6 finding raised.

**Revisit triggers.** Reconsider this only if either becomes true:

- An **actually-observed** instance of this race class occurs (not a
  theoretical review finding) — i.e., a session genuinely loses work or
  produces confusing state because of a stale-read release, takeover, or
  forced-handoff decision.
- This repository's operating model shifts toward materially higher
  concurrent-session, multi-writer load on the same issues (today's
  desync/contention tooling — `discover.selectionDesync`,
  `discover-shared-file-overlap` — targets _different_-issue
  parallelism, not concurrent claim decisions on the _same_ issue).

**Candidate files (if ever pursued)**:

- `idd-template/.github/instructions/idd-claim.instructions.md` (Claim-state
  parsing rules, marker format)
- `idd-template/.github/instructions/idd-overview-core.instructions.md`
  (Claim format / Unclaim format sections)
- `idd-template/.github/instructions/idd-resume.instructions.md`
  (Operator-present release Step 2 — the actual writer of today's bare
  `unclaimed-by`; a guarded release marker needs this call site too, or
  the race it targets would remain unguarded here)
- `src/scripts/marker-helpers.mts` (marker regex/parsing)
- `src/scripts/protocol-helpers.mts` (marker classification)

Deliberately deferred, not `needs-decision`: there is no currently
blocking choice, since kurone-kito/idd-skill#1985 already resolved its
own narrower question. This record moved here from
kurone-kito/idd-skill#2000, which stayed open only as a findable record
until one of the revisit triggers above fires.

### Context-inheriting delegation residual risk

kurone-kito/idd-skill#2624 adopted a documented positive-framed
mitigation for the [Orchestrator delegation](../.github/instructions/idd-claim.instructions.md#orchestrator-delegation)
context-inheriting fallback: the delegation brief must state
explicitly that the delegate is the sole worker for the named issue,
with no peer workers to coordinate with or wait on. `#2624` itself was
scoped to the wake-up-discipline stall pattern and did not evaluate
this mitigation against a different, related failure mode: a
context-inheriting delegate mistaking itself for the orchestrator that
dispatched it, rather than the worker the brief names it as.

kurone-kito/idd-skill#2802 recorded direct field evidence that neither
that positive-framed mitigation, nor an added explicit negative
instruction naming the failure mode directly, reliably prevents it.
Three independent occurrences: a context-inheriting fork (sharing the
orchestrator's full transcript) whose brief opened with the documented
positive-framed statement nearly verbatim still produced a first-turn
status line functionally identical to the orchestrator's own
immediately-preceding turn-ending text — "I dispatched a worker and am
waiting for its completion notification" — despite there being no such
sub-worker, in two independent occurrences (each corrected mid-session
only by an explicit follow-up message naming the confusion directly).
A third occurrence, during the authoring pass that drafted `#2802`
itself (2026-09-09), added an explicit negative instruction ("you are
not an orchestrator, there is no sub-worker, YOU are the worker") to
the brief; the fork still ended its first turn describing having
"delegated to a background fork" and "waiting for a completion
notification," with zero tool calls made, and a second differently
worded attempt with the same negative framing reproduced the identical
zero-tool-call echo. Only abandoning delegation and performing the
work directly in the orchestrating session's own turns made forward
progress. After switching away from the context-inheriting mechanism
in the originally reported session, the failure mode did not recur
across roughly 13 further delegated dispatches in that session — a
small, uncontrolled sample, but consistent with a non-context-inheriting
mechanism addressing the failure at its root rather than through
better-worded briefs.

**Maintainer decision** (Groom hearing, 2026-09-10): adopt both
mitigations together rather than continuing to iterate on brief
wording the evidence shows does not reliably work. State the
non-context-inheriting delegation mechanism as a strong preference,
not merely a suggestion, whenever the calling tool offers one, and
record the context-inheriting fallback's residual role-misread risk
explicitly as a known, accepted limitation in both
`idd-claim.instructions.md` and `docs/idd-workflow.md`'s Orchestrator
fan-out variant section.

### Lite claim rationale

The lite claim file keeps only the rules; their rationale lives here.

- **Forced-handoff author bind.** The lite file requires the comment
  author to equal the marker's `forcedBy` field unconditionally, which is
  stricter than the full spec's opt-in `requireAuthorMatchesForcedBy`. It
  blocks a same-identity self-signed hijack, where a displaced session
  spoofs a different `forcedBy` name while posting the marker itself
  (preventive; no observed incident yet).
- **Sticky successor pair.** Forced-handoff re-derives the adopted pair as
  the active claim on every resolution pass, so a later plain
  `claimed-by supersedes: none` cannot activate and reads as contested
  (preventive; no observed incident yet).
- **Heartbeat branch invariant.** A `claimed-by` with the active
  `{claim-id}` but a different `{agent-id}` or `branch:` is not a
  heartbeat. The claim-id is public, not a secret, so it proves nothing
  about the poster on its own (preventive; no observed incident yet).
- **Later claims stay diagnostic (`#3268`).** A later trusted
  `claimed-by` with a different `{claim-id}` cannot dispute Claim
  verification step 3, because Claim-state parsing rules 4 and 6 could
  never have activated it while the current claim is active.
- **Pre-mutation guard scope.** The work-lite guard's checks 3-4 bind the
  cwd and branch only once B2 starts; before that, the claim check alone
  applies (preventive; no observed incident yet).
- **Claim-comment body.** `gh issue comment` and `gh api -f body=` silently
  reject HTML-comment-first bodies, so the written fallback posts a JSON
  payload instead (preventive; no observed incident yet).
- **Pre-check (c) before the gate.** The fresh-claim gate ignores
  `--claim-id`, so it cannot tell "yours" from "a competitor's"; pre-check
  (c) runs first for that reason (preventive; no observed incident yet).

### Lost-claim cleanup (issue `#4042`)

On 2026-10-12, PR `#4018` review raised four edge cases for the pre-claim
worktree that a lost fresh claim leaves behind: a `--record-tokens` failure
after `git worktree add` (review comment `4242624517`); an `unclaimed-by` posted
after an authoring hold that followed a successful assert (`4242624520`);
removal outside the clone-scoped lock (`4242577825`); and `git branch -d`
refusing a branch whose tip is not merged into a lagging local `main`, so the
branch survived (`4242489039`). The decided policy (maintainer hearing,
2026-10-12) covers them. PR `#4058` amended the procedure, and the `#5068`
split below then replaced its inline script with a mode of the F4 cleanup
helper.

On 2026-11-07, in this repository's shared clone after fetching `origin/main`,
twelve linked worktrees were ancestors of `origin/main`, had an empty
non-ignored status, and had ignored content only under `node_modules/`. The
exact-tip script kept every one, because no tip equaled `origin/main` and the
ignored-inclusive status was not empty, so each stayed registered and blocked
the next claim of its issue. Abort and needs-decision release did not run any
cleanup. Issue `#5068` took on that gap and exceeded the M candidate-file
limit: 10 changed paths and 9 parsed keys against a limit of 8, with the
claim-push gate stopping before any push. Roadmap issue `#5133` split it into
the helper task (issue `#5134`) and the documentation task (issue `#5136`).

- Cleanup acts on one lineage. The helper accepts only fresh routing that
  proves one exact released or stale claim (claim id, agent id, and branch)
  whose only local occupant is the requested registered worktree, and only when
  the worktree-local IDD lock names the same claim and agent. An active claim,
  another claim id, a missing release marker, a held lock, or an ambiguous
  route refuses with no mutation. A legacy active claim with a null id cannot
  match, so it keeps the worktree.
- A failure before a trusted `claimed-by` marker exists has no lineage. A
  `--record-tokens` failure after `git worktree add` leaves a worktree with no
  marker and no matching lock, and the earlier script removed it on a clean
  status and a tip equal to the base. That generic unclaimed-worktree route is
  gone (issue `#5068`): the helper refuses it, and the instructions preserve
  the worktree and stop, including the orchestrator's pre-created worktree. A
  failure that leaves a claim active is not a trigger either. The session may
  release its own claim through Abort, and the verified
  `unclaimed-by` is then a trigger, but only after step 4's `--acquire` has
  created the worktree lock: `--record-tokens` writes only the generated-tokens
  record, so an earlier exit has no lock for the helper to match and it holds at
  `claim-lock-mismatch`. It never posts `unclaimed-by` on another session's
  nonce win.
- Liveness needs independent confirmation. A claim marker, a matching lock, and
  a clean status do not show that no session is working in a worktree: the lock
  records no process liveness, and issue `#3141` showed that a matching
  worktree can hold a same-host session's uncommitted work. Apply therefore
  needs `--attest-no-live-session`, which records an operator's independent
  confirmation, and a session never supplies it from its own claim evidence.
  A dry run is read-only and needs no flag.
- Removal comes before deletion, and nothing is forced. Git refuses to delete a
  branch checked out in any worktree, so `git worktree remove` (no `--force`)
  runs first. Branch deletion is `git branch -d`, not the earlier `-D`, because
  a released branch may still hold commits that exist nowhere else. When `-d`
  refuses, for example against a lagging local `{default-branch}`, the helper
  reports the leftover branch (`released-branch-remains`) and never
  force-deletes it. The deny rule on `git branch -D` is unchanged. The helper
  never fetches, fast-forwards the primary checkout, resets, stashes, or
  deletes a remote branch.
- The worktree must be clean. The only allowed content is a lone ignored
  `node_modules/`, which moves to the F4 private destination. `git status`
  cannot see assume-unchanged or skip-worktree entries, so the helper also
  checks every `git ls-files -v` tag.
- Apply is serialized. The helper takes the clone-scoped lock itself, and it
  re-verifies lineage, lock, and branch tip after taking it, after the
  preservation move, and before removal. A dry run takes no lock.
- After a verified release, a failed cleanup keeps the `unclaimed-by` marker
  and whatever the helper's report says remains (the worktree and branch, a
  preserved `node_modules/` destination, or only the branch), and stops with
  that report. The instructions never retry the removal by hand or claim a
  successor. A
  successful cleanup is followed by the fresh-claim gate, and the helper claims
  nothing.
- On `instructions-only` there is no helper runtime, the clone-scoped lock has
  no helper-free fallback, and liveness cannot be checked. The instructions
  preserve the worktree and branch and escalate instead of reproducing the
  removal by hand. The earlier helper-free fallback, one clone per worker, is
  retired with the inline script.
- The inline script was removed from both claim files instead of kept beside
  the helper, so its gates cannot drift from the helper's. The core, discovery,
  and Lite claim bundles each had under 40 bytes of headroom, so the script's
  bytes paid for the new instructions and no limit was raised.

### Local-only issue branch refs (issues `#4914` and `#5238`)

On 2026-11-01, issue `#4675` kept a local-only branch and its commit after its
implementation exceeded the declared candidate-file limit, and nothing was
pushed (roadmap `#4913` records it). A5 scanned local worktrees and matching
remote refs but not local branch refs, so that ref read as "no branch found". A
fresh claim would have met `git worktree add -b` refusing the existing branch
before the claim POST. A released claim that named the ref as an
inheritable branch would have entered the re-claim sequence, which expects a
remote branch and could discover the missing remote ref only after the claim
markers were posted. Issue `#4914` added the helper side to
`resume-claim-routing` and `claim-issue`. This entry records the decisions that
the procedure text in the claim files and the resume detail follows.

- One verdict, three reasons. `local-branch-present` is a single verdict, but
  its results differ in what is safe, so every instruction keys on the
  `reason`: `local-branch-inheritable`, `local-branch-unexpected`, or
  `local-branch-unreadable`. A row keyed on the verdict alone would send an
  unexpected ref to the attach command.
- Preserve, never delete. A local-only ref can be the only copy of work. The
  gate therefore stops before any marker, worktree, or branch, and an uncertain
  ref (unowned, changed, unreadable, or out of scope) is kept with no claim
  marker posted. The gate only reads.
- The attach is a written route, and the claim comes first. The helper's next
  action says it cannot re-claim an inheritable ref. The own-worktree gate of
  the fresh-claim order (issue `#4067`) ignores a pre-created worktree only when
  it is clean and has no commit beyond the base or sits at its live remote tip,
  and a local-only branch with kept commits meets neither condition, so
  attaching first reads as an occupied worktree. The existing re-claim sequence
  already orders the claim before the attach (issue `#4071`), so the local-only
  route replaces its gate, preflight, and attach script rather than adding a
  second sequence. It reads no remote and attaches with
  `git worktree add <path> <branch>`, never with `-b`.
- The tip is checked again, and a moved tip stops the route. The helper
  compares two reads of its own. The route re-checks the recorded tip before the
  claim POST, again in the attach script under the clone-scoped lock, and reads
  `HEAD` under the worktree lock before B2. It does not restart after a
  mismatch, because the next gate read would take the moved tip as inheritable.
- Scope stays a manual step. The helper checks released-claim identity, linked
  pull requests, worktrees, and tip stability, and it reads no changed path, so
  the content-scope audit (§CSA) runs before any marker.
- The claim files stay short. The discovery and Lite claim bundles had 37 and
  11 bytes below their 98% ceiling, so each file carries only the verdict, the
  `reason` key, the attach command, and one link. The three results, the
  preserve rules, and the attach route live in the resume detail, which has no
  bundle budget. The standard file paid for its bullet by dropping a resolver
  implementation note, the verdict list its bullets repeat, and a field list
  that the helper reference already holds, and it ends 7 bytes under its
  ceiling. The Lite file cannot move obligations out (E12 step 1 skips lite
  files), and its row took `bundle-claim-lite` from 21,549 to 21,775 of 22,000
  bytes, so the operator approved raising that limit to 23,900 on 2026-11-16
  (a `nearCeilingRaiseApprovals` record).

## Work and self-review

The 2026-10-17 review error reported in
[issue #4566](https://github.com/kurone-kito/idd-skill/issues/4566)
concerned a draft carried in
[issue #4479](https://github.com/kurone-kito/idd-skill/issues/4479): it
misstated the history of [issue #3838](https://github.com/kurone-kito/idd-skill/issues/3838)
and omitted [issue #1019](https://github.com/kurone-kito/idd-skill/issues/1019)
as the source of the high-contention-only overlap scope. Both claims could
have been checked against their source records before review. The new
pre-review check requires current-source verification and places support
in the existing packet, without changing its schema or the review.

On 2026-11-06, an untracked local recovery report in the shared default
checkout blocked a claim helper's fast-forward for unrelated issues. The
helper reported only `primary-not-ready`, and authoring guidance did not
forbid creating a worktree or writing into that checkout. Issue `#2452` had
already identified that dirty paths can block primary-checkout fast-forwards.
Issue `#5058` adds a targeted `primary-worktree-dirty` diagnosis only after a
failed fast-forward, preserves successful fast-forwards with unrelated
untracked files, and makes the authoring checkout boundary explicit. Only the
operator moves paths out of the shared checkout; the helper never stashes or
removes them.

### B1 Step 3 — install-deps silent under-install detection

Two independent fresh-worktree sessions observed `pnpm install
--frozen-lockfile` report apparent success while silently leaving
`node_modules/.bin/tsc` missing (root cause unconfirmed; suspected pnpm
store/hardlink race). `scripts/verify-install-deps.mjs` is a thin
generic wrapper: run the configured install command, verify a key
binary exists, retry the install exactly once if it does not (including
when the install command itself fails), and fail loudly with an
actionable message if it is still missing after the retry. The existing
install-deps idempotency contract is preserved — the wrapper never
deletes or resets state, so reruns in fresh, reused, or recreated
worktrees still need no manual cleanup (#1237). It also validates the
resolved `pnpm --version` against the major pinned in `package.json`'s
`packageManager` field before running the install command at all,
replacing the fail-fast behavior `engines.pnpm` used to provide via
pnpm's own `engineStrict` — removed because `engineStrict` enforced
that field transitively against every downstream consumer installing
this package, not only this repository's own contributors (#3043; see
[docs/idd-helper-scripts.md's package-manager profile
note](idd-helper-scripts.md#helper-runtime-profiles)).

### WorkTrunk cwd caveat

An adopter session, using WorkTrunk's automation-safe invocation (`wt
switch --create ... -x true`), observed a `Cannot change directory —
shell integration installed but not active` diagnostic that did not fail
the command. From that point onward, the agent harness's own tool output
repeatedly reported the shell's working directory as reverted to the primary
worktree root, even immediately after a command that had run correctly in the
sibling worktree. Attribution between the harness's own working-directory
tracking and WorkTrunk's shell-integration hook could not be isolated (no
control-group session was available), so this stays a documented structural
gap in B1's guidance, not a claim against either component: the one-time B1
self-check gives no signal to keep re-verifying the working directory after
this diagnostic appears, even though the "working directory persists between
commands" assumption can silently stop holding from that point on (#2332).

**What to do**: once this diagnostic appears, treat the working directory
as unverified for every later command in the session — confirm it (e.g.
`pwd`) before trusting a command that depends on the current directory,
rather than assuming it still matches the last-known worktree.

### B1 self-check — Grok Build file tools bound to launch workspace

A Grok Build session's file-read and file-edit tools resolve relative
paths against the session's launch workspace — the primary clone,
whose HEAD B1 keeps on `{default-branch}` — not the shell's current
directory, so a `cd` into the sibling worktree does not rebind them.
Reproduced by creating a sibling worktree, writing a unique marker
only into that worktree's uncommitted `README.md`, then running Grok's
workspace-default grep for the marker: it found nothing, while the
same grep given the sibling's absolute path found it immediately. A
shell `cd` into the sibling and a `pwd` reporting the sibling path
both looked like a passing B1 self-check throughout (#2819,
2026-09-10).

This is a different failure class from #2114's off-convention
worktree-creation primitives (`grok --worktree`, `isolation:
worktree`, `x.ai/git/worktree/*`): there, B1 creates the wrong
worktree altogether; here the worktree is correct and only the file
tools' workspace binding stays stale. It sits alongside #2332's
WorkTrunk cwd-tracking caveat above as another way a harness's own
working-directory signal can drift from what B1's self-check actually
verifies.

**What to do**: for a harness whose file-read/edit tools stay bound to
the launch workspace, pass every such tool call the sibling worktree's
absolute path instead of relying on a shell `cd`; a shell `pwd`
reporting the sibling path is not evidence those tools moved with it.

### C1/B2 critique pass — Grok `spawn_subagent` needs a bounded fallback

Grok Build's critique-pass row, unlike Codex CLI's, had no fallback
when `spawn_subagent` is unavailable, unsuitable, or fails — Grok
_has_ `spawn_subagent`, so a successful-but-unbounded pass never fell
back to a structured self-critique. In the Grok Build IDD loop that
shipped PR #2814 for issue #2774 (observed 2026-09-09, #2814): B2 plan
critique ran 387 s across 43 tool calls, C1 diff critique ran 575 s
across 40 tool calls, and a C1 re-critique whose brief named two files
plus
`git diff origin/main...HEAD` and said "keep this short" still ran
172 s across 25 tool calls and opened extra search rather than staying
on the named slice. The findings were usable, but one docs-only issue
spent roughly 19 minutes in critique subagents; Claude Code's `Agent`
path for the same C1 role is typically a short bounded review, while
Grok's general-purpose subagent treated the checklist as an
open-ended explore (#2825).

This is a different Grok gap from #2819's file tools bound to the
launch workspace (above) and closed #2114's worktree-creation
primitives: those are B1 worktree/tool-cwd; this is the C1/B2
critique _mechanism_ row.

**What to do**: give Grok's critique row the same fallback class Codex
already has (structured self-critique when delegation is unavailable,
unsuitable, or fails) without inventing a wall-clock or tool-call cap,
and require the critique brief to name the files or diff under review
so an unsuitable pass is easier to distinguish from a thorough one.

### C1/B2 — Bound delegated critique waits

The no-cap stance from
`kurone-kito/idd-skill#2825` covered slow but returning Grok passes:
the observed 387-second, 575-second, and 172-second passes all produced
usable findings. A later field-feedback report from the dotfiles run found a
delegated Cursor pass that waited about 32 minutes without returning a findings
list, leaving the unattended loop unable to reach its structured fallback
(observed 2026-09-26, `kurone-kito/idd-skill#3542`). The default
`critiqueLoop.subagentWaitCeiling = PT20M` addresses that hang case
without treating the slower returning passes from
`kurone-kito/idd-skill#2825` as failures. The parent must apply the ceiling
through the harness's own per-invocation
timeout control, rather than wrapping the delegated command in a timeout
utility as the failure mode documented by
`kurone-kito/idd-skill#3449` warns against. A
harness that cannot bound its delegation primitive must record that
residual risk and use structured self-critique instead.

### B2.1 — Premise verification (decision-transcription issues)

Field evidence showed a worker asked to transcribe a maintainer's
already-recorded decision into documentation, where the decision's own
rationale asserted a checkable fact about what a prior change shipped
that the shipped code's own comment contradicted. The worker held,
surfaced the primary-source evidence, and only continued after the
maintainer corrected the record via an addendum. Nothing in the shared
instructions prompted that judgment call, and a documentation-only PR
has no test suite to catch a silently transcribed false premise later
(#1390).

### B2.2 — Example field-name verification

Issue `#2806`'s own "Proposed change" section cited an illustrative
gate field, `claimValid: false`, that did not exist anywhere in
`schemas/pre-merge-readiness.schema.json` — the real fields are
`claim.matchesExpectedClaim` / `claim.claimLost`. B2.1 did not apply
because that issue was an ordinary bugfix issue, not
decision-transcription, and the fabricated field appeared in an
illustrative example, not a rationale claim, so nothing in the written
instructions caught it during that issue's own implementation, PR
`#2875`; a Codex review caught it instead, after the text had already
shipped once. A maintainer hearing recorded on issue `#2878` added
this narrow, adjacent check rather than broadening B2.1's own
condition.

### B3 — De-duplication refactor: check for behavior parity, not just body equivalence

Closes a real regression class hit during #1208's `gh-exec.mts`
consolidation: 10 of 22 call sites silently lost `execFileSync` stdio
isolation / timeout options that a local `runGh` wrapper had been
adding when the wrapper was collapsed into one shared function. It was
caught only by an ad hoc critique pass and a reviewer comment, not by
written implementation guidance (#1238).

### B–C — Follow-up discovery bypassed issue authoring

On 2026-08-24, issue #2231 recorded that B-phase workers discovering
separate follow-up work had no unconditional in-file route to the optional
issue-authoring companion and had been observed creating issues directly.
The B–C guard now routes that work through Stage 1 or preserves it in a
durable issue comment when the companion is unavailable
(kurone-kito/idd-skill#2231).

### Stage 1 — Shared hold ownership conflict

On 2026-08-24, issue #2231 also recorded that a shared authoring label did
not identify the session holding a follow-up target, leaving concurrent
passes able to race through reuse and body wiring. The per-target trusted
owner-marker protocol, visible-note JSON posting, persisted anchor identity,
fresh re-reads, and same-owner heartbeat renewal before edits close that
observed conflict path (kurone-kito/idd-skill#2231).

### Stage 1 — Non-atomic new-issue publication window

During the 2026-08-24 remediation of issue #2231, review verified a concrete
create-then-label race: a newly created follow-up could exist without the
authoring label between two separate mutations, allowing another Discover
pass to see it before the hold was applied. The atomic create-with-label
requirement, capability check, and stop-before-create fallback close that
publication window (kurone-kito/idd-skill#2231).

### Stage 2 — Set-level release rollback safety

The same remediation exposed a set-level rollback hazard: if an early label
removal closed its target generation before a later removal failed, the
restoration owner check could fail and leave that target visible to Discover.
Release markers are therefore provisional until every target, with the anchor
last, has been verified; release retries reuse the verified marker comment ID
instead of appending an indistinguishable duplicate. Anchor identity is
persisted in every owner marker, and every Stage 1 edit re-reads both the
target and the set anchor (kurone-kito/idd-skill#2231).

### B3 — Dependency drift vs. own diff: a typecheck/lint diagnostic

A `typecheck`/`lint` failure in a file the current diff never touched
can look like a bug in the diff itself, when it is really dependency
drift or a broken `{development-branch}` baseline — the #1164/#1193
incident cost real debugging time this way before the guidance below
existed.

### B3 — Local test flakiness under concurrent load: hosted CI is authoritative

Field evidence from roughly eight to ten concurrent local worktree
sessions on one machine showed delegated workers hitting local test
timeouts on specs their diff never touched; every failure passed an
isolated re-run and the hosted CI run (a dedicated, non-shared runner)
stayed green each time. This was plain CPU/resource contention, but
each occurrence cost real investigation before a worker could conclude
"environmental, not my change" — and the pattern recurs more as
adopters scale out concurrent sessions (#1391). Hosted CI governs when
it disagrees with a local outcome for the same commit; that does not
waive the fix-validate / pre-push-validate requirements themselves.
On the Windows host, when the repository sets
`commands.pre-push-validate-windows` to a usable command, the pre-push
gate runs that entry: the static check groups and the Windows-targeted
Node tests, as decided on 2026-11-30 (kurone-kito/idd-skill#5411). The
full `test:scripts` stage then runs on WSL and hosted Linux CI. When the
entry is omitted or unusable, the gate runs `pre-push-validate` on
Windows, and that command's full `test:scripts` stage runs there too.

### B3 — Host-local validation admission (kurone-kito/idd-skill#4426)

The operator reported repeated host crashes when local validation runs
overlapped on 2026-10-16 (roadmap `#4426`). `idd-worker-budget` is checked
before dispatch, so it can stop new workers, not validation in sessions
already running. The clone-scoped lock serializes shared-clone fetch and
worktree operations; it is neither an operating-system-user test slot nor
safe around a multi-minute run because a killed owner can leave it locked.
`idd-local-admission` holds the per-user slot around the complete command.

An expiry means exit `75` plus `local-admission: expired` on stderr: the
command did not start. Report it without rerunning or passing it. Issue
`#1391`'s flakiness diagnosis applies only after a test ran and failed; an
admission expiry does not qualify. A bare `75` is the command's own status.

### B3 — Edit the canonical source of a generated docs/instructions file, not its mirror

This repository generates several `docs/**.md` and
`.github/instructions/**.md` files from an `idd-template/` canonical
source via `sync-docs.mjs`. Editing the generated mirror directly is
silently discarded on the next `sync-docs.mjs --apply` run, since the
mirror and its canonical source are often byte-identical or
near-identical, giving no visual cue at a glance. Only a
`.github/instructions/**.instructions.md` mirror carries an
`idd-generated-from` banner at its top -- a `docs/**.md` mirror never
does, so checking for the banner alone misses exactly this file class.
Both real occurrences in this repository were `docs/**.md` files
(`docs/idd-helper-scripts.md` and `docs/policy-constants.md`, both
caught pre-commit via `git status` plus a manual
`audit/sync-manifest.json` lookup, never merged but each costing a
revert-and-redo cycle -- observed 2026-09-03, `#2548`), and a
structurally identical bug independently surfaced the same session
inside a brand-new `audit-docs.mjs` checker (observed 2026-09-03,
`#2477`): its file-attribution logic
initially cited the generated mirror in a drift finding instead of the
canonical source, for the same root cause. Checking
`audit/sync-manifest.json`'s `syncPairs` for a matching `target` entry
closes that gap and catches this before any work is lost.

### B3 — Scope overrun returns to authoring

A work session that found the issue's real scope larger than its effort
estimate used to stop and ask a human what to do. The work phase said
what to do with a follow-up, but not with an overrun of the claimed
issue itself, so the overrun ended in a chat question. Observed on
kurone-kito/idd-skill#4064 (2026-10-12 10:39 and 23:55 UTC, and
2026-10-13 00:38 UTC) and kurone-kito/idd-skill#3824 (2026-10-10 13:36
UTC). Each answer took the recommended option: hold the issue or split
it by hand. The hand split of #4064 then produced a duplicate child
(#4093, closed as not planned). kurone-kito/idd-skill#4130 added the
authoring-time check, the over-scope split threshold that
`audit-authored-issue`'s `effort-candidate-file-limit` check enforces.
This route is its work-phase counterpart (kurone-kito/idd-skill#4138).

- **Stop, do not push.** An over-threshold diff is what the authoring
  check would have split before publication, so finishing it only
  produces an oversized pull request. The trigger is the distributed
  `audit-authored-issue` helper's own check (the profile-selected
  command, with the body on `--stdin` and the target's resolved
  `--marker-prefix`, so a target with another prefix or without a
  local config still reads its effort marker), run on the issue body and
  again on a copy that has the diff's canonical paths as a leading
  `## Candidate files` section and is otherwise the body. The canonical
  paths are every path the branch changed since its branch point
  `git merge-base origin/{development-branch} HEAD`, whether committed,
  staged, unstaged, or untracked: the union of
  `git diff --no-renames --name-only <branch point>` (the working tree
  against the branch point, with both sides of a rename) and
  `git ls-files --others --exclude-standard`, minus generated mirrors
  that exist at the branch point: a file whose `idd-generated-from`
  banner names a different path, or a sync manifest target. A canonical
  `src/**/*.mts` source carries a banner that names itself, so it
  stays in the list. Each path goes on its own bullet in the contract's
  Candidate files format. Review of PR 4160 pointed out that a
  three-dot `git diff` would see committed paths only, while the route
  runs before anything is pushed. Reusing the check keeps its counting rule
  and its applicability: only a coherent `S` or `M` effort marker is
  checked, and a body that carries a `Split out of #<n>` line is
  exempt, since returning a split child would only split it again.
  The route passes `--shape child` for every issue. The child shape
  counts paths the same way the orphan shape does, but it does not add
  the orphan-only section requirement (#4434), so a legacy S or M orphan
  without a `## Candidate files` section passes the effort-limit finding
  that the route stops on. The child shape's `candidate-files-not-empty`
  finding still reports that missing section, but the route does not stop
  on it. #4064, the motivating overrun, was an orphan issue, and an
  over-limit orphan still fails under `--shape child`. The route applies only
  with a helper runtime. An `instructions-only` installation has no
  helper to measure with, and a manual count would copy the threshold
  values out of their single source, so a session there continues as
  it did before this route existed.
- **Evidence first.** The comment records the estimate, the candidate
  files, the changed files, and the split proposal, so the next author
  sees the overrun without redoing the work. The proposal goes into the
  comment whether or not the companion is installed, so a handoff that
  fails later loses nothing.
- **Release, not hold.** The next action belongs to authoring, and no
  human decision is pending, so the worker releases instead of keeping
  a hold, and does not apply the needs-decision label, which would turn
  the overrun back into a question. The release follows the shared
  Abort rule: revalidate ownership, update the digest to show the
  release, then post `unclaimed-by` for the same `{claim-id}`, so the
  digest never keeps a stale work-phase state. After the
  release it runs the claim phase's `lost-claim-cleanup` from the
  primary checkout, the one procedure built to run after a claim is
  gone (its active-claim gate requires the release). The route names
  no destructive git command of its own: the distributed Claude Code
  baseline denies `git reset --hard`, `git clean -f`, and
  `git branch -D` (`docs/permissions.md`), as review of PR 4160
  pointed out after an earlier draft added a reset and a clean. So
  `lost-claim-cleanup`'s own gates decide. A worktree that still holds
  commits, changes, or ignored files such as installed dependencies
  fails them and stays, and that procedure's leftover rule applies:
  the claim phase's orphan hold covers the next claimant, the same as
  for any other claim lost after dependencies were installed.
- **The companion owns the hold.** The authoring label is the
  companion's owner-marked lock, and the companion refuses a target
  with an active claim. So the worker releases first, and the
  companion, run from the primary checkout once cleanup is done, then
  holds the issue under its own owner markers and publishes the held
  split. Between the release and that hold, Discover's authoring guard
  does not protect the issue, so another session can claim it first.
  Review of PR 4160 raised that window. The route does not add a lock
  for it: the companion's own conflict rule refuses the claimed target,
  and the evidence comment already carries the split proposal, so the
  refused handoff degrades to the no-companion path. Whether the
  original issue becomes the roadmap anchor or is closed as superseded
  is the companion's decision, except that a verified held split of a
  published pull request is finalized by the
  [D2 route](#finalize-a-verified-held-scope-split-issue-4678). Without
  the companion, the split proposal stays in the overrun comment for the
  next triage. In both cases the worker still never creates authoring ad
  hoc. The
  "Unplanned follow-up work" rule to keep the Stage 1 B–C hold does not
  apply here, because the claimed issue itself is being returned rather
  than continued.
- **Known gap.** Without the companion, nothing marks the released
  issue, so Discover can select it again before the next triage reads
  the overrun comment, and the next session can overrun again.

### C1 — Search sibling code for the same defect shape before closing

A bug fix scoped to the single reported call site can leave the
identical defect shape unpatched elsewhere in the same file, or in an
independently-maintained sibling implementation of the same logic.
`#1471` fixed a stale-multi-instance-rollup defect in
`classifyCiChecks` (`protocol-helpers.mts`); a follow-up C1 pass on
that same PR separately found the identical shape in
`ci-wait-state.mts`'s independently-maintained equivalent, filed as
`#1478` -- outside the original issue's own acceptance criteria.
`#2475` (a shared, loop-wide `consumedDispositionIndexes` `Set` in
`matchTrustedAdvisoryStickyDispositions`, `protocol-helpers.mts`, that
let only the alphabetically-first named bot be credited when a single
disposition reply named several) repeated the pattern in the same
file: the reported bug and its initial fix covered only that one
function, and a separate critique pass -- run to verify the fix, not
to search for new work -- found the identical shape unpatched in a
second, structurally separate loop (the `#1018` notice carry-forward
path, the more common of the two code paths in practice). When a bug's
root cause is a reusable defect shape rather than a one-off typo,
search the rest of the containing file -- and any
independently-maintained sibling implementation of the same logic --
for the same shape before treating the fix, or a C1 critique of it, as
complete (observed 2026-09-03, `#2552`).

### C1/E10 — Evidence-grounded self-review with a round cap

The operator asked on 2026-12-20 (roadmap `#5655`) whether adversarial
self-review costs more quality than it adds. The repository records and the
published research both give a mixed answer, so the rules bound and ground
self-review instead of removing it.

**What the repository recorded.** Observed 2026-10-13 in issue `#4101`:
repeated authoring findings cost about 100,000 reviewer tokens per round.
Issue `#3943` (2026-10-09) recorded that about ten E10 passes on issue
`#3878` handled wording-level Low findings before
`critiqueLoop.e10MaxPasses` existed.

The committed C-phase critique snapshot, `docs/idd-critique-snapshot.json`,
records `sampleCount: 0` and `publishable: false`, so the effect of the C-phase
critique is unmeasured.

**What research reports.** Each claim carries its source type, because the
sources differ in strength:

- Huang et al., ICLR 2024 (peer reviewed, <https://arxiv.org/abs/2310.01798>):
  without external feedback, prompting a model to correct its own reasoning
  often fails to help and can lower accuracy.
- Kamoi et al., TACL 2024 (peer-reviewed survey,
  <https://aclanthology.org/2024.tacl-1.78/>): self-correction works with
  reliable external feedback. There is no reliable evidence for it from
  prompted feedback alone, outside tasks suited to it.
- Laban et al., 2023 preprint (<https://arxiv.org/abs/2311.08596>), on 2023-era
  models: models challenged with "are you sure?" changed their answers in about
  46% of cases, and accuracy fell about 17%.
- Panickssery et al., NeurIPS 2024 (peer reviewed,
  <https://arxiv.org/abs/2404.13076>): LLM evaluators favor their own outputs.
- An unreviewed 2026 preprint (<https://arxiv.org/abs/2610.01471>): one
  same-model review plus one cross-model review caught more planted errors
  than two same-model reviews. It also repeats, from earlier work, a report
  that a second same-model round raised false positives by 62%.
- Tie et al., NeurIPS 2025 Datasets and Benchmarks Track (peer reviewed,
  <https://arxiv.org/abs/2510.16062>): self-correction helps on some reasoning
  tasks, so the effect depends on model and task.

**Decision.** Keep evidence-grounded review and the CLI review delegates.
Require evidence for each finding, frame the reviewer neutrally (an empty
findings list is a correct result), and cap the rounds: one completed-draft
review plus at most two scoped verifications in issue authoring, and at most
two critique passes in the C phase. Issue authoring has two exceptions: if,
after both verifications, a finding that breaks an acceptance criterion or a
safety invariant remains or a revision changes more than wording, the operator
decides whether one more runs, and the review of a roadmap body revised only by
writing child numbers into `## Tracks` does not count toward the cap. This
takes no position that self-review is harmful in general.

## PR submit

### D2 — Adding a new CI job: dispatch-first rollout

This repository's `copilot_code_review` ruleset re-reviews every push
to a PR branch, so Copilot/Codex review cost tracks push count roughly
1:1 regardless of which files or CI jobs a given push touches. A new
CI job whose target runner cannot be exercised locally compounds this:
each debugging attempt needs a real push-and-wait round trip, so every
unverified hypothesis about why the job fails costs a full review
cycle on top of the CI minutes spent. Landing the job
`workflow_dispatch`-first and validating it via manual dispatch runs
does not reduce that review cost by itself -- the review re-run is
driven by the push, not by the job's trigger wiring -- but it does
stop an unproven job from auto-running (and burning runner minutes,
and adding failure noise) on every unrelated push during the same pull
request's remaining lifetime. The one path that does avoid review cost
entirely is iterating a Windows-/macOS-targeted job on a branch with no
open PR yet: this repository's `copilot_code_review` ruleset only
reviews PR-associated pushes, so a push to a PR-less branch never
triggers a review at all -- this is why that non-PR shakeout pattern is
worth documenting as an option, scoped to CI-infrastructure-focused
work, even though it deviates from the normal early-PR-then-iterate
practice.

Observed 2026-09-10 on PR #2897 (issue #2892): three
independently-reasoned, unverified commits debugging a
native-Windows-only CI hang in a new `lint-windows` job each triggered
a fresh full Copilot and Codex review and left the job's own
regression test failing at a near-identical elapsed time each round --
direct evidence none of the three changed anything that mattered, and
each round could only be diagnosed by pushing and waiting on a real
run, since this repository's own IDD implementation sessions are
WSL/Linux-only and cannot exercise a `windows-latest` runner locally
(Refs #2892, non-blocking).

### Finalize a verified held scope split (issue `#4678`)

The operator's 2026-10-17 hearing on issue `#4435` decided that a split
issue's draft pull request is closed and that the §LWR route then removes its
worktree (answers 7a and 7b,
[decision comment](https://github.com/kurone-kito/idd-skill/issues/4435#issuecomment-6231043615)),
but it left both steps to the owner. Roadmap `#4673` automates them once the
replacement set is verified. The post-push gap behind it was observed on
2026-10-15 (UTC) on issue `#4375`: F2 found 15 candidate files against an M
limit of 8, yet pull request `#4399` merged. Issue `#4678` writes the last step
of that handoff. After the companion publishes the held replacement roadmap,
the standard PR-submit file finalizes the superseded pull request, worktree,
and source issue. The pre-merge text that releases the claim and hands the
split over belongs to issue `#5055`, so this route starts after that handoff
and edits none of it.

The route is verify-first. Every write waits for the read-only preflight items
it depends on, re-read just before it, and the preflight covers the whole
replacement set and a safe LWR dry run, so an incomplete or uncertain set
leaves the pull request, worktree, and source issue as they are, for recovery.
The set check combines three sources, since none proves it alone.
`authoring-set-members` lists the issues whose trusted, unedited owner marker
carries the set. The roadmap's `## Tracks` list names the intended children. A
fresh read of each issue shows that it is open, carries the authoring label or,
for a released child, is confirmed by its trailers (see the delayed route
below), and records `Split out of` the source. A missing child or a Tracks
mismatch means the set is not verified, so nothing is written. The set must
also exclude the source issue: a pre-first-push split may use the source as the
roadmap anchor, and step 4 would then close the replacement roadmap itself.
The source issue needs no active claim and a trusted `scope-overrun` record,
and a post-push pull request must still be a draft at the recorded head, so a
head pushed after the decision cannot be closed unseen.

A released set is one whose every member is open and unclaimed, without the
authoring label, with the anchor's trusted `release-complete` marker for the
latest generation of this set present and the set's snapshot re-fetched and
verified. A mixed set, with some members carrying the authoring label and some
not, is not a released set: `release-complete` is set-level, and the autonomy
contract permits it only after every target has lost its label, so a mixed set
fails closed. The roadmap is a member too: after release it carries no label
either, so the same rule covers it, and the child-mapped SHA check does not
apply to it. That marker closes its own generation, so an earlier generation's
marker does not count. Every child-mapped SHA in the trusted inventory must
appear in a `(cherry picked from commit <sha>)` trailer on the child's branch,
read with `git log --format=%B "{development-branch}..origin/<child-branch>"`,
after `git fetch origin "+<child-branch>:refs/remotes/origin/<child-branch>"`,
because a single-branch clone may leave that ref absent or stale. The transfer
checks the same trailer in `<recorded-HEAD>..HEAD` of the child's worktree. The
preflight has no trusted record of a released child's pre-pick HEAD, so it reads
the branch range instead. A released child with no mapped SHA fails, so an empty
mapping is never confirmed. A later revert of a pick keeps its trailer in
history, and this check does not detect it. That limit is accepted here. Before
either cleanup path, the route re-runs the preflight item, re-fetching the set
snapshot. Step 2 closes the PR, so the later re-runs replace its draft check
with a closed, unmerged PR at the recorded head; requiring the draft again would
block every completed post-push split. A pre-first-push run has no PR, so it
omits the PR check. LWR runs after the preflight, and a pre-first-push overrun
skips the PR close. The roadmap has no `Split out of`, branch, or trailers, so
only its own state applies to it. Finalize never touches a child's worktree, so
a dirty child worktree or commits beyond the transfer do not block it. Cleanup
still reports the PR state, the LWR report, and the next action, and never
bypasses the LWR preservation or lock gates.

The order of writes follows what each step protects. The pull request closes
first and is re-read at the same head before LWR starts, because LWR would
otherwise remove the worktree under a pull request that is still reviewable. An
uncertain close is re-read before any retry, so a repeated call cannot hide a
state change. LWR runs next. Only after cleanup succeeds does the source issue
close as not planned, with the replacement roadmap linked, and only after that
closure is verified does the needs-decision label come off; the route names it
by its configured key, `labels.needsDecisionLabelName`, not a literal. Removing
the label first would leave an open, label-free, and therefore claimable issue
between the steps. If LWR refuses or fails after the pull request is closed,
the issue stays open with its label, which keeps it out of Discover (the route
applies and verifies the label first when a pre-first-push issue lacks it), the
remaining worktree data stays, and the report names the partial state and the
next action. This recovery is preventive; no observed incident yet. A
pre-first-push overrun has no pull request, so that step is skipped, and its B3
release may have removed the worktree already, which the dry run reports as
nothing to recover. LWR removes the worktree but not its local branch, so the
route counts only the worktree's absence as cleaned and leaves the branch.

The route has no resume path of its own. Review of pull request `#5197` on
2026-11-13 ran six Copilot rounds, and four of them (rounds one, three, five,
and six) attacked two constructs that the first draft added beyond the issue: a
rule that a rerun skips each step whose result already holds, and a route-owned
record of the no-live-session confirmation. Each repair added surface for the
next finding, so E10's second escalation tier applied and both were removed.
After a partial state the route reports the state and the next action, and a
retry then stops at the preflight (a closed pull request is not a draft), so an
operator finishes the remaining steps by hand. The issue asks only for that
report.

LWR keeps its own step 2: nothing in the helpers shows whether another session
is still working in the worktree, so the helper takes either the operator's
attestation (`--operator-confirmed-no-live-session`) or the mechanical-evidence
basis of issue `#4969`, and refuses a mutation without one. The docs say a
session never supplies the attestation from its own claim evidence. The route
adds no attestation record of its own: it requires §LWR step 2 to have a basis
independent of this session's claim evidence before any write, and the
attestation stays as unverifiable by the helpers as §LWR defines it, with the
same accepted residual risk as the scope decision (hearing answer 3 on issue
`#4435`). Without a basis nothing is written, instead of the refusal appearing
after the pull request is closed. This reads the existing rule and adds no
waiver; it is preventive, with no observed incident yet.

The route needs a helper runtime, for the set listing and for LWR, and names
both commands by their profile-selected form because a bare binary name only
works under the user-global profile. Under `instructions-only` no helper lists
the set, and a manual check would copy the owner-marker grammar out of its
single source, while §LWR's written fallback is operator-run, so the route
stops before any write there. A supported adopter then learns that cleanup is
unavailable before the pull request is closed, not after. This is preventive;
no observed incident yet.

No claim is active when the route runs, because the handoff released it and LWR
needs a released claim, so the claim revalidation gate has nothing to check.
Each write waits on the preflight items it depends on, re-read just before it,
which takes its place and fails closed on any change; a fresh LWR dry run
cannot be one of them after cleanup, since it removes the worktree. The route
never releases or relabels the replacement set. Stage 2 remains the explicit
human release gate, and the route changes neither `dangerouslyAutoDecide` nor
its default. Closing the pull request leaves its remote branch in place,
because remote-branch deletion belongs to F4 after a merge; this is preventive,
with no observed incident yet.

## Review triage

### E1 Step ordering made review triage wait for CI (2026-09-28)

An operator report from an unnamed adopter described E-phase leaving
unresolved review items while the loop waited for CI. Investigation of
the current corpus found a verified textual/logical gap, rather than
adopter-side confirmation: full-profile E1's opening sentence and the
lite profile's precondition led workers to wait before fetching, while
the full profile's actual CI condition only gates Step 2's watermark
(issue #3577). The drift traces through #988, #1297, and #3465, which
progressively delayed Step 2 without stating that Steps 1 and 3 were
independent; the lite profile's 2026-07-22 authoring commit
`9a95e5858` also placed the condition before Step 1.

The correction keeps the watermark safety gate and lets review snapshot
and triage proceed while CI or the expected advisory re-review is
incomplete. The next full E1 entry records the deferred watermark after
those signals resolve.

### Review-fix escalation examples

Issue kurone-kito/idd-skill#2223's clone-scoped lock continued to draw
new P1 concurrency findings over several review rounds even after
replacing mtime-based staleness with PID-liveness checks. PR
kurone-kito/idd-skill#2389 removed automatic stale-lock takeover and
replaced it with a timeout that reports the lock path and holder PID
for manual recovery, matching Git's own `index.lock` collision
behavior (observed 2026-09-01, kurone-kito/idd-skill#2389). That
simplification was safe because the issue's acceptance criteria
required acquire/release, not automatic stale-lock recovery.

The CommonMark-targeting structural-evidence parser for issue
kurone-kito/idd-skill#2767 was implemented in PR
kurone-kito/idd-skill#2840. An adversarial automated reviewer
surfaced distinct gaps between the parser's supported behavior and
CommonMark rendering over 27 review rounds, each an in-scope
correctness gap rather than a repeating symptom of one mechanism
(observed 2026-09-10, kurone-kito/idd-skill#2840). The loop ended
after the operator accepted three remaining findings as a documented
limitation and filed kurone-kito/idd-skill#2865 as the scoped
follow-up.

### Whole-class sweep: why the E13 reply names the pattern and the count

E9's sweep rule ("fix the whole class, not just the flagged line") was
soft in three ways: it left "systemic" undefined, it swept "the current
diff (and adjacent sections)" rather than a defined file set, and
nothing in the reply showed that a sweep ran, so a session that skipped
it looked the same as one that did it. The old text also asked for "one
commit"; the rule now asks for the same push, because the review cost
is per push and commit atomicity is a separate repository rule. E10's
round-count heuristic (Tier 1) is a complementary, round-level check
for the same area and did not stop the cases below. The trigger is now a
finding that names a searchable pattern, which narrows the old
"systemic finding" wording on purpose: a class with no searchable form
(a wrong ordering, a missing step) is not swept by this rule. The lite
twin keeps the old wording; porting the rule there is a later issue.

Observed 2026-10-05 on kurone-kito/setup.ubuntu#201, an adopter
re-import reviewed on 11 heads (kurone-kito/idd-skill#3801):

- The same dangling clause, `reset on pass)`, sat at two sites of the
  imported template, `idd-pre-merge.instructions.md` and
  `idd-merge.instructions.md`. Copilot reported the first at head 2
  (01:34Z); Codex reported the second at head 8 (09:15Z). Both files
  were in the pull request's diff throughout.
- A hard-coded base branch was reported site by site: B1 at head 3,
  the lite D1 at head 4, the signed-merge wrapper at head 5, F4 at
  head 8, and the lite D3 and D3.5 at head 9. Each report cost a push
  and a fresh round of up to three review bots.

Replay through the written rule:

1. `reset on pass)` at head 2. Both reviewers quoted the fragment as a
   code span, so the finding names a pattern. Searching the pull
   request's changed files (50 at that head) for it finds one more
   instance, in `idd-merge.instructions.md`, so the same push fixes both
   sites and the E13 explanation says it swept `reset on pass)` and
   fixed 1 other instance. Head 8's report of the second site never
   happens.
2. `origin/main` at head 3. The finding is a hard-coded base branch
   where the configured one applies. A search for the literal in the
   changed files at that head (50 files) hits 18 lines in 7 files: 2 in
   `idd-work`, 6 in the lite `idd-pr-submit`, 3 in the lite `idd-work`,
   2 in the lite `idd-merge-handoff`, 1 in the lite `idd-review-fix`, 3
   in `docs/idd-helper-scripts.md` and 1 in
   `docs/idd-design-rationale.md`. The rule asks for each instance of
   that defect, so every hit is judged against it: the rationale
   example (`git diff origin/main...HEAD` in a review-cost story) is not
   an instance and stays, the instances are fixed in the same push (the
   head-3 fix swept 3 files), and the reply names `origin/main` with the
   number of other instances fixed, which tells a reader that one
   flagged line led to a sweep of the changed files.

What a text search cannot find: of the six sites of the base-branch
defect, three held the literal (B1, the lite D1 and the wrapper); the
other three did not. They were a `<default-branch>` placeholder, a
missing `--base`, and a gap in the closing-set logic. The sweep rule
cannot reach them, which is why the reply states the pattern that was
searched: a reader or the next review wave can re-run that search, and
a count of `0` needs the pattern named, so "swept, nothing else found"
stays distinguishable from "not swept".

A file the pull request does not change is never swept: widening the
diff to every match multiplies the review surface of one push. Its
instances go to the pull request body's follow-up list (editing the
body follows E12's PR body sync rule; a reviewer's finding there is
rejected under E5's "Reject now but should do eventually" rule). "The
files this pull request changes" is the set D3.6 already derives with
`git diff --name-only origin/{development-branch}...HEAD`, and a source
file and its generated mirror count as one instance. The count belongs
to a swept item: an item already fixed by an earlier push cites that
commit instead, and an Accepted item with no E13 reply (a critique-pass
finding) has nothing to carry it. The rule adds no checker, only a
signal: E10 runs before the reply is written and never sees it. The audit pins the
four clauses (trigger, file set with the same push, limit, reply
content) so that a later rewording cannot drop one silently.

### Merge-main livelock under fast-moving `main`

Under heavy concurrent-session load, `{development-branch}` can advance
before one {sync path → E1 → F1/F2} cycle finishes, re-triggering
`behind-no-conflict`; naive repetition livelocks, never reaching F3
while `{development-branch}` keeps moving (observed 2026-07-22,
PR #1612). The fix is procedural, not structural: post the
`review-watermark` as the last action before F3's
`idd-merge-execute.mjs --apply` on every pass, so anything that happens
after — a CI rerun settling, a new disposition reply, another
`{development-branch}` advance — stales it and fails `--apply` closed on
`review-currency` rather than merging on data the retry has since
invalidated.

### Bot-comment wording matchers need a real-sample evidence bar

IDD classifies advisory-bot output (CodeRabbit, Copilot, Codex) by
exact wording, and every classifier's own detection patterns were
added one wording at a time, each after a separate field report —
with no consistent evidence bar for how many real samples justified
adding one. Issue #2641 derived its courtesy-acknowledgment template
from 18 of 18 real samples; issue #2710 was closed as not planned on a
10-of-10 sample that showed the proposed signal never appears on its
own; issue #3193 was accepted on a single second-hand report from a
private repository, with the key sentence never captured verbatim (so
that span is matched structurally instead). No committed copy of any
real bot body backed any of these decisions, so nothing would have
noticed if live vendor output later drifted from what a matcher
expected — the #1880 suppressed-comments parser going stale unnoticed
is exactly that failure mode realized.

Issue #3263 resolves the inconsistency with a single rule, applied
going forward: a new wording enters `BOT_WORDING_CLASSIFIERS`
(`protocol-helpers.mts`) only with at least 3 real samples from at
least 2 distinct PRs, added to
`tests/fixtures/bot-comment-corpus/corpus.json` in the same PR, each
entry recording its own provenance (bot login, PR number, review or
comment id, and the revision's `editedAt` when the body came from
GraphQL `userContentEdits`) so anyone can re-fetch and re-verify it.
`tests/bot-comment-corpus.test.mts` enforces the bar mechanically: it
re-runs every registered classifier over every corpus entry that names
it, and separately checks each classifier's own real-positive-sample
count and distinct-PR count against the 3-sample/2-PR floor. A
classifier that predates this rule with fewer real samples than the
bar requires is not retroactively broken by it — it is named on a
test-pinned grandfather list instead, each entry stating its
originating issue and the search that found too few samples, so
widening that list is a visible, reviewable edit rather than a silent
exception.

Copilot review coverage (`findLastCopilotReviewCommit`,
`resolveLatestCopilotReviewClause`) is a companion fix from the same
roadmap, not part of this wording-matcher rule: it moved from a
denylist (every review counts as covering except the one exact #3015
error template) to a positive signature (`classifyCopilotReviewBody`'s
own recognized-shape check), closing the same fail-open direction a
wording denylist has — an error message in new wording no longer
silently counts as a covering review.

### Zero-Accepted-PATH-A advisory re-review gate

Without this gate, E8's zero-Accepted-PATH-A path would skip E14 (the
only step that requests a fresh primary-advisory-bot review) entirely,
so a PR whose Copilot findings were all Rejected in a given pass could
reach F2's advisory-convergence check with the bot never having
reviewed the resulting HEAD (#1442). The gate closes that gap by
running E14's Primary advisory bot procedure at the now-stable HEAD
whenever a durable marker records that the last non-empty snapshot at
the current HEAD zeroed out on a completed-review PATH B disposition
(condition (a)), before proceeding to F1.

Condition (b) — the current HEAD's eligibility for AW3-S's
settled-window (non-pending) entry — is a defense-in-depth backstop
for a narrower subset of cases: D4 and F2 each already consult AW3-S
independently for this same settled-window entry (#2726), but a
true-virgin empty snapshot (one that never satisfies condition (a) on
its own) otherwise never runs E14 through this gate specifically.
Condition (b) guarantees that path also reaches the stale-request
recovery cycle (and its route to `COPILOT_UNAVAILABLE`), rather than
depending solely on D4/F2 revisits eventually accumulating enough
AW3-S cycles on their own.

The gate's own state was originally tracked only in the current
session's in-memory recollection of its last E1-E3 pass ("this
episode"), with no durable, GitHub-visible record: a session that
crashed, restarted, or resumed after that pass had no way to
reconstruct whether the gate should have fired for the current HEAD.
This recurred, and was deferred, seven times across PR #3048's own
review cycle (issue #3031, merged 2026-09-16) before a Groom-hearing
decision (2026-09-17) scoped a narrow fix (#3064): a dedicated
`zero-accepted-path-a-gate` marker (see
`idd-review-triage.instructions.md`) now persists which condition
fired and the HEAD SHA it was evaluated against, read back on every
evaluation instead of relying on session-local memory; a marker
recorded against a HEAD SHA that no longer matches the PR's current
HEAD — for example, after a sync-path merge advances HEAD — is stale
and does not satisfy the gate for the new HEAD.

### Inventory branch-only commits before scope-overrun cleanup (issue `#4683`)

Issue `#4683` reports that on 2026-10-25, in issue `#4531`, a clean worktree
still held two unpublished commits whose changes matched the held replacement
split. The `#4531` thread does not record that observation, so the date and
count are as reported in `#4683`, unverified in `#4531`. A clean worktree is not
proof that its branch is disposable: treating it as disposable could lose
reusable implementation or make the replacement child repeat it.

The Scope overrun section of `idd-work.instructions.md` requires this inventory
before LWR, lost-claim cleanup, or closure. Its commands, with `<dev>` for the
development branch and `<source>` for the source branch:

```sh
git fetch origin "<dev>:refs/remotes/origin/<dev>"
git rev-list "origin/<dev>..<source>"
git cherry "origin/<dev>" "<source>"
git log "origin/<dev>" -- <paths-of-the-SHA>
```

A plain `git fetch origin` follows only the configured refspec, which in a
single-branch clone can leave `origin/<dev>` stale or absent. The explicit
destination in the first command updates that remote-tracking ref either way.

`git cherry` reports `-` for a patch-equivalent commit in base, even when a later
base commit reverted that change, and it does not print the base-side SHA. So a
`-` counts as already in base only when `git log origin/<dev> -- <paths>` lists
exactly one commit, which is the equivalent. A second commit touching those
paths, a revert or an unrelated later change, maps the commit instead. The test
is conservative on purpose: a wrong "already in base" means the replacement
child never receives the change.

Each other commit maps to a split-proposal child by path overlap with the
child's Candidate files (unclear overlap blocks), or to not reusable. A merge
commit stops the inventory and cleanup, and the worktree and issue stay as they
are. Post the inventory on the source issue with the branch, the base and head
SHA, and one line per SHA that records pushed or unpushed. Child issue numbers
come from the authoring set (`authoring-set-members`), not from this comment, so
the posted inventory is never edited. The machine record is posted with
`post-idd-marker --type commit-inventory`. A failed or uncertain POST stops
cleanup (preventive; no observed incident yet), and the comments are read back
before any retry, because a second live record stops cleanup. With no
branch-only commit, the entry list is empty, and the record is still posted.

Before `--apply`, the live `git rev-list` set and each `-` path check must match
the posted inventory. LWR writes `refs/idd-lwr/<branch>` whenever the branch has
unpushed commits. So when unpushed SHAs exist, the ref must exist after
`--apply` and resolve to the tip recorded before `--apply`, because a ref left
by an interrupted recovery can contain a SHA without backing up this cleanup. A
missing ref means the backup did not happen, so cleanup stops. Each unpushed SHA
must then be an ancestor of that ref. Each pushed SHA must be an ancestor of
`origin/<branch>`. Both checks use `git merge-base --is-ancestor`, and any exit
code other than 0 or 1 is a stop.

The re-check before cleanup first refreshes the base with the explicit refspec
and stops on failure, because a stale tracking ref can accept an inventory after
the base advanced. It then matches the live SHA list and re-runs each `-` row's
path check, because a new base commit can invalidate a `-` disposition without
changing the SHA list. It reads exactly one trusted, unedited inventory comment
for the live head; zero, several, or edited comments stop. This is an interim
rule. The durable record is the `commit-inventory` marker
(kurone-kito/idd-skill#5213). Its selector accepts it only when exactly one
trusted, unedited record exists for the live head. The prose rule applies only
when no machine record exists for the live head. Separately, an edited,
untrusted, malformed, wrong-issue, or repeated record stops cleanup, and so does
a trusted, unedited record for an older head when no record names the live head.
None of these falls back to prose.

Finalize never transfers: a child picks only under its own fresh claim, so a
released child must already carry its trailers when finalize runs. A child picks
from its own worktree after its fresh claim, one SHA per `git cherry-pick -x
<sha>`. It records `HEAD` before the pick and aborts only when
`CHERRY_PICK_HEAD` exists. It confirms each pick by the `(cherry picked from
commit <sha>)` trailer in `git log <recorded-HEAD>..HEAD`, not by patch-id,
because a conflict-resolved pick differs from its source. It retries only the
unconfirmed SHAs.

A failed transfer keeps both worktrees, both branches, and the source issue
open, and reports the SHA list with the reachability check. A held child cannot
claim, and a released child no longer carries the authoring label that the
finalize preflight requires, so a transfer can stall with no safe route forward.
A released child takes a delayed route instead. The preflight accepts it when
every child-mapped SHA in the trusted inventory appears in a `(cherry picked
from commit <sha>)` trailer on the child's branch, the same trailer the transfer
checks, so a conflict-resolved pick is confirmed too. A released child must pass
this trailer check at preflight. A held child keeps the rule that its
child-mapped commits are confirmed before steps 3 and 4, not before the PR
close, and it also keeps the label check. A child whose transfer is unconfirmed
stops the route: the source stays open and is reported.

A base that advances after the inventory is posted leaves the record stale, and
finalize then stops. Superseding a stale record is a follow-up, not part of this
change.

A not-reusable mapping is a record only: discarding it needs explicit owner or
user authorization and the LWR `--apply` gate, never `--force`.

### An advisory bot's embedded-but-unthreaded findings: mirror the detection scope, not the gate scope

`#2197`'s live 30-day sweep (337 merged PRs, observed 2026-09-03) found
a `coderabbitai[bot]` review in the older "🧹 Nitpick comments" /
"⚠️ Outside diff range comments" collapsible-body format can carry a
specific, file/line-cited finding with **zero** corresponding threaded
review comment — e.g. PR
`#1897` review `4863787336` (zero threaded comments on that PR at
all) and PR `#1871` review `4860403155` (a Major finding, only
unrelated Copilot threads present). E1 Step 3's "Review bodies" rule
only pulls
a review into `ReviewItems_snapshot` when its state is
`CHANGES_REQUESTED`; every sampled review here was `COMMENTED`
(CodeRabbit's own state for a nitpick/outside-diff finding), so the
whole review body — not just the embedded finding — was invisible to
E1, and E4-E8 never Accepted or Rejected it (#2559).

This is CodeRabbit's analogue of Copilot's already-solved
`suppressedCount` gap (#1880, `advisory-convergence.mts`): a finding
that exists in a bot's review but has no GitHub thread of its own.
Unlike Copilot's, CodeRabbit is a non-gating PATH B advisory bot here
— the fix mirrors #1880's _detection pattern_ (parse the embedded
findings, compare against threaded-comment count) but not its
_gate-enforcement scope_: an uncovered finding becomes an ordinary
PATH B `ReviewItems_snapshot` entry, not a new merge-blocking check.

`extractCodeRabbitEmbeddedFindings` / `countUncoveredCodeRabbitEmbeddedFindings`
(`protocol-helpers.mts`) do the parsing: scoped section-by-section
(heading to next heading), then file-grouping by file-grouping, then
finding-header-line by finding-header-line — not a full HTML/Markdown
parser, since CodeRabbit's own nested `<details>` structure has no
documented grammar to parse against. One sharp edge found while
building the severity-word regex: `\bTrivial\b` never matches inside
`_Trivial_` (CodeRabbit wraps each metadata segment in markdown
italics) — regex `\b` treats `_` as a word character, so there is no
boundary between the closing `_` and the preceding letter. Dropping
the trailing `\b` (there is no real ambiguity risk in this
already-scoped metadata segment) fixed it.

Newer-format CodeRabbit reviews (`Actionable comments posted: N`,
individually threaded) carry neither collapsible-section heading, so
this parser naturally returns no findings for them — no separate
format-detection branch needed.

### A body finding that names a file or line needs its own disposition

The review-ack rule was built for a review whose body carries only
citation-free remarks. Copilot's "Previously missed" section can also list
a finding that names a file or line and has no inline thread. The observed
case is PR `#3938`, whose file-cited item a `review-ack` alone could clear,
so a confirmed defect could merge with neither a fix nor a deferral.

The gate now splits that section by citation. A citation-free item keeps the
review-ack rule. Each cited item needs its own trusted, unedited reply that
opens with `**Accepted**`, with the recorded-deferral form, or with
`**Rejected**` naming a file or line as its evidence, and the count of such
replies must cover the cited items. Replies match by count because a
body item has no thread to pair with, the same as the review-thread route,
so the reply carries the review-reply stamp that identifies it. A body whose
items do not match its count fails closed, and a body with no per-item view
counts every item as cited when it names a file or line anywhere. A reply that
is edited, untrusted, or posted before the review was submitted does not count.

#### Human COMMENTED review bodies are snapshot input, not approval

The 2026-10-23 v0.17.0 import review found that standard and lite E1
Step 3 selected review bodies by latest `CHANGES_REQUESTED` state, while
the separate `COMMENTED` path described bot reviews. A human reviewer can
submit a substantive, file/line-cited finding in a `COMMENTED` review
with no corresponding thread or regular PR comment; E1 already fetches
the review body, but the selection rule omits it. This was an instruction
selection gap, not evidence of a missed live production defect
([issue #4637](https://github.com/kurone-kito/idd-skill/issues/4637),
[source Gist](https://gist.github.com/kurone-kito/9f2d7871542cb2f7a255f92a7c1232d0)).

The correction is selection-only: include substantive, unsettled human
body findings as PATH A and carry them through existing E4-E6 triage and
review-body disposition rules. E6 settles a rejected body item only with
a trusted, unedited, stamped top-level `**Rejected**` disposition that
names the exact review URL and a unique finding identity. E5 records an
Accepted decision without an E6 reply; the item stays selected until E13
posts a trusted, unedited, stamped post-fix top-level `**Accepted**`
reply naming the same review URL and finding identity. An absent or
ambiguous match stays selected. Keep raw review submissions separate
from regular PR conversation comments. `COMMENTED` is not `APPROVED`; it
neither clears approval requirements nor changes the
`CHANGES_REQUESTED` gate. Copilot identified the E6/E13 phase mismatch
in [PR #4651](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4357459996)
(preventive; no production incident observed); CodeRabbit independently
identified the same phase mismatch in
[PR #4651](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4357504432)
(preventive; no production incident observed). The body-only rule
requires its exact review URL and finding identity in the actual stamped
E6/E13 top-level reply because the generic phase reply forms do not name
them. Codex identified this gap in
[PR #4651](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4357848065)
(preventive; no production incident observed).

Codex then found that a human body finding could be skipped while a
matching thread was selected, then re-added after the thread was resolved.
The E1 rule now matches the exact cited path and underlying claim, not just
an area or topic, and counts a resolved thread as coverage only when its
trusted, stamped reply names the body's exact review URL and unique item
identity. E13's fix commit must be in current HEAD, or E6's rejection
evidence must still hold there; otherwise the body remains selected. This
closes the convergence gap reported in
[PR #4651](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4358413107)
(preventive; no production incident observed).

Copilot's follow-up review found that both standard and lite left the
substantive boundary, splitting independent claims, and stable identity
implicit ([PR review](https://github.com/kurone-kito/idd-skill/pull/4651#pullrequestreview-5626114653)).
The rule now defines actionable defects, risks, and change requests as
substantive; omits praise, acknowledgements, and status-only text; splits
independent claims with their evidence; and identifies each by a unique
cited `path:line` or a short unique title. This is preventive; no live
production incident observed.

Use raw review submissions to identify source findings; inspect regular
PR comments to match the stamped E6/E13 settlement replies.

The operation-local watermark helper does not classify arbitrary human
review bodies. A fresh raw review comparison after watermark publication
restarts E1 if any human review row changed; the comparison covers those
rows even though the helper guard does not classify them. Codex identified
this race in
[PR #4651](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4357089405)
(preventive; no live production incident observed). CodeRabbit identified
the ambiguous guard wording in
[PR #4651](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4357504437)
(preventive; no live production incident observed).

The same-HEAD follow-up on PR `#4651` exposed three more contract gaps:
the E6/E13 reply formats did not repeat E1's URL/identity requirement
(threads [#4358791099](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4358791099)
and [#4358791159](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4358791159));
resolved-thread coverage required a cited path even when a body item used
its unique title (threads [#4358791189](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4358791189)
and [#4358791225](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4358791225));
and E1 omitted E6's maintainer-confirmed rejection terminal (review
[#5627288243](https://github.com/kurone-kito/idd-skill/pull/4651#pullrequestreview-5627288243),
items 1 and 2). These were observed review gaps, not production incidents.
E1 now explicitly applies the shared identity rule to E6/E13 replies,
matches title-only items only by exact unique title and the same claim, and
settles a maintainer-confirmed rejection only with the same review URL and
item identity.

A later Codex review [#4359120694](https://github.com/kurone-kito/idd-skill/pull/4651#discussion_r4359120694)
found standard E1 could select body and unresolved-thread versions of one
finding. Step 3 now omits only same-claim matches at the exact cited path or
exact unique title when no path is cited.

##### Raw-input fixture walkthrough

This is fixture data, not a live review:

```json
{
  "review": {
    "state": "COMMENTED",
    "html_url": "https://github.com/example/repo/pull/42#pullrequestreview-7",
    "body": "The retry at src/worker.mts:42 can write after lock ownership is lost."
  },
  "reviewThreads": [],
  "regularPrComments": []
}
```

E1 Step 3 produces one PATH A snapshot item (`ReviewItems_snapshot`
count: 1) with the review URL above. After E5 accepts it and E12 commits
the fix, E13 posts a settled reply tied to this exact review and finding,
for example:

```text
**Accepted** — fixed in abc1234: check lock ownership before retry. Review: https://github.com/example/repo/pull/42#pullrequestreview-7; finding: src/worker.mts:42. <!-- idd-skill-review-reply -->
```

the next snapshot has zero items for this finding because the stamped
post-fix reply identifies the same review URL and path/line; it is not
re-added solely because the review state remains `COMMENTED`. An E6
`**Rejected**` reply follows its separate rejection path. `COMMENTED`
does not grant approval. The stamped top-level reply is regular-comment
settlement evidence; the raw review remains the finding's source.

### E10 per-issue pass cap (kurone-kito/idd-skill#3943)

Issue `#3878` (PR `#3919`) ran about ten E10 passes in one review cycle.
Most later passes raised Low, wording-level findings on one growing bullet,
and each pass found new wording rather than repeating old findings.
`critiqueLoop.e10NoProgressHoldAfter` did not stop it. The hold fires only
when the same Accepted findings recur across consecutive passes, and a pass
that keeps producing new findings counts as convergence, not stagnation.

`critiqueLoop.e10MaxPasses` (default `2`, issue `#3943`) caps E10 passes per
issue, counted across E9 batches. The cap applies only while no High or
Medium Accepted finding is open, so blocking findings keep their status.
Residual Low findings go to one follow-up issue under the
`review-fix-loop-cutoff` defer source, as the E4/E5 round-count defer does.
The cap is an explicit exception to the rule that E10 runs before E11. It
keeps the validation floor as a precondition: `fix-validate` must have passed
on the current HEAD.

No code counts E10 passes, so the count lives in the agent's own record. A
session that cannot establish the count does not treat the cap as reached.
The C-phase guard `critiqueLoop.cPhaseLowSeveritySkipAfter` was lowered from
3 to 2 for the same reason. Its remaining Low Accepts stay unfixed, as before,
and nothing files them.

### E4/E5 round-count defer cutoff

E4/E5 scored each PATH A item Low/Medium/High with no ceiling on how
many review-fix loop rounds (E1-E15) a PR could cycle through while new
Low-severity findings kept arriving. `critiqueLoop.e10NoProgressHoldAfter`
only fires when the **same** Accepted finding recurs without progress
across consecutive E10 passes — its own "meaningful progress" carve-out
explicitly does not fire when each round surfaces a genuinely new
finding, since that is convergence, not stagnation, by its own
definition. A PR where successive rounds each raise a different, real
Low-severity finding (one advisory bot converges, then a second bot's
own first review arrives after the first bot's findings are fixed,
itself finding something new) triggered no existing guard while
extending indefinitely.

Live-observed cost evidence motivating `critiqueLoop.deferAfterRounds`
(issue #2863, dated 2026-09-10; checkable via `gh api
repos/kurone-kito/idd-skill/pulls/<n>/reviews`,
`user.login == copilot-pull-request-reviewer[bot]`): Copilot
review-submission counts of 11-59 per PR were observed on issue #2018,
issue #2255, issue #2264, issue #2368, issue #2403, and issue #2840.
Each review-submission count tracks one full E1-E15 loop iteration,
since E14 requests a fresh review after every push, unless the head is
settled by the low-risk tier: the convergence verdict's lowRiskTier.tier is
"low-risk", AND the helper outcome is SATISFIED, AND copilotPending is false,
AND sameHeadMarkerPresent is false.

Repository-owner-confirmed scope (2026-09-10, before #2863 was
drafted): only Low-severity PATH A items are eligible for the deferral
disposition — Medium and High stay fully blocking, matching
`e10NoProgressHoldAfter`'s own precedent ("unresolved High/Medium
findings remain blockers until fixed or explicitly redirected by a
maintainer"). The default threshold (`15`) is an explicit starting
point the repository owner expects to tune once real usage data
exists, not a final calibration.

This rule is superseded for needs-decision items by
[the needs-decision deferral entry](#needs-decision-deferral-of-review-findings-kurone-kitoidd-skill3776).

`Reject (defer)` reuses the existing `**Rejected**`-prefixed reply
format instead of introducing a new top-level disposition category:
`isDispositionComment` already parses "starts with `**Rejected**`," and
F2/F3 pair dispositions to advisory comments 1:1 by count — a new
category would require touching that parser and gate for no functional
gain, since a deferred item's terminal state (rejected, with a reason
and a linked follow-up) is identical in shape to an ordinary rejection.

#### Sequencing the deferred follow-up against its originating issue (kurone-kito/idd-skill#2877)

E6's follow-up-issue rule requires a `Refs #<originating-issue>` line
on the deferred-work follow-up, and `Refs` is deliberately non-blocking
everywhere else in this workflow (including `discover-roadmap-graph`'s
cycle exemption) so an ordinary citation never stalls Discover. That
general rule is wrong for this one follow-up shape specifically: the
deferred work cannot be meaningfully implemented before the PR/issue it
was deferred from actually lands, yet nothing stopped Discover from
picking up the follow-up immediately. Rather than changing `Refs`'s
general semantics, `discover-readiness-check.mts` adds a narrow,
marker-scoped rule: when a candidate's body carries the
`<!-- <marker-prefix>-authoring-defer-source: review-fix-loop-cutoff -->`
marker, its `Refs #<N>` reference is resolved the same way an ordinary
`Blocked by #<N>` line is — excluded from Discover while `#<N>` stays
open. An unmarked issue's `Refs` lines are completely unaffected.

A follow-up filed under the second defer-source value,
`review-needs-decision`, takes the same rule: see
[the needs-decision deferral entry](#needs-decision-deferral-of-review-findings-kurone-kitoidd-skill3776).

#### Reconciling the deferred follow-up with its pull request (kurone-kito/idd-skill#3624)

E5 defers a finding by filing one follow-up issue, and the source review
thread then gets a `**Rejected** — deferred to follow-up issue #<n>`
reply. The reply needs the issue number, so it can only be posted after
the follow-up exists. That order fails toward a duplicate, never toward
a lost finding: replying first would leave a resolved thread naming a
follow-up nobody created. Filing is several non-atomic remote writes
(journal record, issue creation, identity record, owner marker, member
record) and the reply comes after all of them, so nothing reconciled the
two halves when a session stopped between them.

Observed 2026-09-29 to 2026-09-30, follow-up #3615 for the pull request
that implemented #3591 (#3604). Copilot opened a review thread at 16:12Z.
The first session filed #3615 for it and posted its owner marker at
16:54:20Z, but the journal record stayed `pending` and the deferral reply
was never posted. After a forced handoff the successor saw an unreplied
thread, judged it fresh, and fixed it in the pull request itself; nothing
pointed it at #3615. When the pull request merged and #3591 closed, the
`Refs #3591` line stopped holding marked follow-ups back in Discover
(#2877), so only the authoring label still kept #3615 out of Discover,
although it described work already delivered. It was closed by hand as
not planned. The successor's own follow-up for the same pull request
(#3617) carried its reply, so the sequence works when uninterrupted.

Frequency, from a GitHub search over the marker text on 2026-09-30 (the
search index may undercount): 17 issues carry the marker since
2026-09-10. Two are excluded, #3398 (its findings came from an E2 critique
pass, so no thread exists) and #3394 (no parseable `Refs` line). Of the
remaining 15, 14 have a matching `deferred to follow-up issue` reply on
the originating pull request and #3615 is the one that does not. That is
one confirmed incident in 15, so low frequency, but nothing automated
would ever catch it: F3's unresolved-thread gate only forces someone to
answer the thread, not to notice the follow-up.

Decision: `pre-merge-readiness` reports every open marked follow-up whose
sole `Refs` line names the pull request's origin issue as `deferFollowUps`,
and F3 blocks on `deferred-followup-unreconciled` until the pull request
names it (body, conversation comment, review body, or any review-thread
comment, resolved ones included), and on `deferred-followup-unverified`
when the follow-up set cannot be enumerated completely. Either repair
clears the first gate: a reply on the source thread when the finding is
still deferred, or a pull request comment when it was fixed in the pull
request or is no longer needed. Any author counts, because this proves the
pull request names the follow-up, not that the choice was right. A trusted
IDD-operational comment is the exception: the live status digest lists the
open blockers, this gate's own follow-up number included, so counting it would
let the digest entry for the blocker clear the blocker (preventive; no
observed incident yet).

Rejected alternatives:

- **Reply-first ordering.** It leaves a resolved thread naming a follow-up
  nobody created, which is worse than a duplicate follow-up.
- **Detecting the gap at successor resume or E1.** It needs an instruction
  pointer that the bundles at the context ceiling cannot hold, and it only
  helps when a successor exists.
- **Clearing only on the exact reply format.** A fix made in the pull
  request is a valid outcome that never produces that reply, so requiring
  it would force a false "deferred" reply.
- **Enumerating through the origin issue's timeline.** It pages through
  every comment event of the origin issue, where the marker search is one
  call.

The same reconciliation covers a follow-up filed under the second
defer-source value, `review-needs-decision`: see
[the needs-decision deferral entry](#needs-decision-deferral-of-review-findings-kurone-kitoidd-skill3776).

#### 2026-09-15 recalibration to 12, using a month of real data (kurone-kito/idd-skill#2999)

By 2026-09-14, roughly a month of historical review-fix-loop data
existed to sample, even though the `15` default itself had only been
live for 4 days (2026-09-10 to 2026-09-14) of that month — the
analysis below draws on historical loop lengths recorded under
whatever cutoff was active at each sampled PR's own time, not on `15`'s
own accumulated track record; a smaller, dedicated post-rollout
subsample (merged PRs since 2026-09-10) is examined separately below
for that narrower, apples-to-apples comparison — see that subsection
for its corrected size and figures; an earlier draft of this
introduction cited a stale, since-corrected count here. Pulling the 400
most recently merged PRs in this repository (`gh api graphql`,
`repo:kurone-kito/idd-skill is:pr is:merged`, counting `reviews` nodes
with `author.login == "copilot-pull-request-reviewer"` per PR — the
same counting method the entry above already cites) over a `mergedAt`
range of 2026-08-17 to 2026-09-14 (roughly 28 days) gave an initial
full-sample (n=400) distribution of min=0, p25=1, median=2, p75=4,
p90=7, p95=9, p99=17, max=22, mean=3.42, with only 1 PR (0.25%)
reaching 20 or more rounds and none reaching 25 or more.

**Correction (2026-09-15, same-day PR review, `chatgpt-codex-connector`):**
a reviewer on this recalibration's own pull request found that a PR
inside the sampled window with 59 Copilot reviews makes the
above-reported max of 22 impossible, and asked for the sampling
methodology to be reconciled before relying on it for calibration.
Independently re-running the count with full result-set pagination
(the initial pass, like this same mistake made once directly against
this recalibration's own draft text, silently truncated any PR with
more than 100 total review-timeline entries — precisely the highest
outlier PRs) against the identical 400-PR sample gives a corrected
distribution of min=0, p25=1, median=2, p75=4, p90=7, p95=9, **p99=21,
max=59** (`#2264`), mean=3.63. Threshold coverage: 35 PRs (8.75%)
reached 8 or more rounds, 17 (4.25%) reached 10 or more, 9 (2.25%)
reached 12 or more, 7 (1.75%) reached 15 or more, 5 (1.25%) reached 20
or more, and 3 (0.75%) reached 25 or more (the same 3 also reach 30 or
more). Every percentile from p25 through p95, and the 9-PR (2.25%)
count at the `12`-round threshold this recalibration actually turns
on, are **unchanged** by the correction — only the tail beyond p95 (p99
and max) and the coarser high-end threshold buckets (≥20/≥25/≥30) were
affected, consistent with an undercount that only silently truncates
the small number of PRs busy enough to exceed 100 total review-timeline
entries.

Of the six PRs originally cited for the stale `15` default, five merged
inside this 400-PR window — issue `#2255`, issue `#2264`, issue
`#2368`, issue `#2403`, and issue `#2840`; only issue `#2018` (merged
2026-08-15) predates it — and their corrected, fully-paginated Copilot
review-submission counts are 21, 59, 11, 11, and 32 respectively,
spanning nearly the full original 11-59 citation range. Issue `#2264`'s
59 is in fact this sample's new corrected max. This specific tension —
between the 2026-09-10 rationale's 11-59 citation and this
recalibration's own first-draft sample, which had wrongly reported a
max of only 22 — traces entirely to the pagination undercount corrected
above, and is resolved by that correction: it was a bug in this
recalibration's own data collection, not a genuinely different or
unreconcilable counting methodology between the two entries. This is a
narrower claim than "the review-fix-loop measurement approach itself
has no open questions" — see the two caveats below, which this
correction does not resolve.

Splitting the sample by merge date (older half 2026-08-17 to
2026-09-03, n=185, versus newer half 2026-09-03 to 2026-09-14, n=215)
showed a clear rising trend consistent with this repository's rising
IDD concurrency and throughput over the same period: mean 3.15 to
4.04 (+28%), p90 5 to 8 (+60%), p95 8 to 10 — matching, not correcting,
this recalibration's originally-reported newer-half p95 of 10. An
earlier draft of this note mis-reported the newer-half p95 as 9 using
a non-standard percentile rounding rule inconsistent with the
nearest-rank method used everywhere else in this analysis; a PR review
correctly pointed out that full-pagination correction can only raise
individual PR counts, never lower them, so a corrected percentile
computed the same way as before can never _decrease_ — recomputing
with the same nearest-rank method used throughout gives 10, unchanged.

**Second correction (2026-09-15, later same-day PR review,
`chatgpt-codex-connector`):** the "68 PRs merged since the `15`
default went live (2026-09-10 onward)" cohort below used a coarse
midnight UTC boundary rather than the actual rollout instant. The `15`
default's own PR (kurone-kito/idd-skill#2867) merged at
2026-09-10T09:20:17Z — 13 PRs credited to the post-rollout cohort
actually merged earlier that same UTC day, before the rollout,
including `#2840` (merged 2026-09-10T08:25:14Z, roughly 55 minutes
before rollout) at 32 rounds. Re-filtering by the actual rollout
timestamp gives a corrected post-rollout cohort of n=55 (not 68), with
mean=5.4 (not 5.56), p90=10 (unchanged), and max=35 (`#2895`, unchanged
— `#2895` merged after rollout either way); the four highest correctly
in-cohort PRs are 35, 23, 17, and 14 rounds (`#2895`, `#2855`, `#2868`,
`#2928`), not 35/32/23/17 as this note previously (still incorrectly)
reported. No visible censoring at 15 either way, most plausibly because
those specific high-round PRs' recurring findings were Medium/High-
severity (exempt from deferral by design) rather than any compliance
gap in the mechanism itself. Spot-checking the highest-count PRs found
no bot/vendor-bump/mass-rename noise skewing the sample: every one is
genuine human-authored feature/fix work, including some small-diff PRs
with disproportionately high round counts from protracted
back-and-forth rather than diff size. This cohort still only
coarsely approximates behavior specifically under the `15` default: a
PR merging after rollout can still carry review activity that started
before it, so PR-merge-time filtering alone does not isolate reviews
actually conducted under `15` — a further, disclosed limitation this
recalibration does not attempt to resolve (see the caveats below).

Twelve sits just above both the full-month p95 (9) and the
most-recent-half p95 (10) — a modest, data-grounded tightening in
response to the observed rising trend, while still exempting roughly
97-98% of ordinary review-fix loops (only 9 of the 400 sampled PRs
cross it, unchanged by either correction above) from the deferral path.
This replaces the original value's stale, cherry-picked justification
(six outlier PRs, not a representative sample) with one derived from a
full representative month, without swinging to an aggressive cutoff
that would defer a meaningfully larger share of ordinary loops. See
kurone-kito/idd-skill#2999 for the full methodology and the acceptance
criteria that applied it across every mirrored occurrence of this
default, and PR kurone-kito/idd-skill#3004's own review threads for
the pagination-undercount, percentile-method, and rollout-boundary
findings and these corrections.

**Open caveat, not resolved by this recalibration** (raised in the same
PR review, `chatgpt-codex-connector`): every figure above counts
Copilot review submissions per PR, the same proxy the original 2026-
09-10 rationale already used to justify `15`. The mechanism this
default actually gates is the same-claim `review-watermark` **post**
count (`idd-review-triage.instructions.md`'s round-count cutoff
section), which E1 refreshes once per snapshot and can refresh again
after disposition activity independently of a fresh Copilot
submission — so the two counters are not guaranteed to move 1:1, and
watermark-post counts could run higher than Copilot-review counts on a
PR with several disposition-driven refreshes in the same round. This
recalibration reuses the existing proxy symmetrically for both the old
and the new value rather than introducing a new one, so it does not, by
itself, make the cutoff's real-world firing rate any less well
understood than it already was under `15` — but a rigorous fix would
mean re-deriving this whole distribution against actual watermark-post
counts (parsing each sampled PR's comment history for the marker,
not just its review list), which is a substantially larger effort than
this issue's own scope of recalibrating an existing default using the
existing counting convention. Left as a candidate follow-up rather than
attempted here.

**Second open caveat** (also raised by `chatgpt-codex-connector`,
alongside the rollout-boundary correction above): filtering the
post-rollout cohort by each PR's own merge timestamp only approximates
"reviewed under the `15` default." A PR merging after rollout can
still carry review activity — including some of its Copilot
submissions — that started before rollout, so PR-merge-time filtering
does not cleanly isolate review activity conducted while `15` was
actually live. Precisely isolating that would require filtering by
each individual review's own submission timestamp rather than the
PR's merge timestamp, which this recalibration does not attempt; the
corrected 55-PR cohort above should be read as a closer, not exact,
approximation of behavior specifically under `15`.

**Third open caveat** (also `chatgpt-codex-connector`): every sample
above is `is:merged`, which excludes a PR whose review loop was still
open (or was closed without merging) at the 2026-09-14 sampling
cutoff — right-censoring that could, in principle, hide exactly the
long, non-converging loops this cutoff exists to control, so the
97-98%-exempt figure describes merged loops observed to completion,
not every loop this policy is exposed to. A same-day spot-check found
this repository had only 3 open PRs and 2 quickly-closed-without-
merging PRs (each open under a day, not long-running) at sampling
time, suggesting the current practical impact is small, but this does
not establish the concern is unfounded in general, and this
recalibration does not attempt to incorporate still-open loops into
the distribution. Left as a candidate follow-up, alongside the two
caveats above.

#### 2026-09-21 correction: count Copilot reviews, not watermark posts (kurone-kito/idd-skill#3162)

The "Open caveat" above expected the claim-scoped `review-watermark`
post count to run _higher_ than the Copilot review-submission count,
since E1 can refresh the watermark independently of a fresh Copilot
submission. An audit of every PR merged 2026-09-16 through 2026-09-21
found the opposite: the `Reject (defer)` disposition fired zero times
across 64 merged PRs, and three of them —
kurone-kito/idd-skill#3137, kurone-kito/idd-skill#3154, and
kurone-kito/idd-skill#3160 — showed why. Their claim-scoped
`review-watermark` post counts were 2, 3, and 3 respectively, while
their actual `copilot-pull-request-reviewer[bot]` review-submission
counts (independently re-verified via paginated
`gh api repos/kurone-kito/idd-skill/pulls/<n>/reviews`) were 6, 38, and
8 — a 3.0x, 12.7x, and 2.7x undercount. Two of the three PRs also split
across two different claim-id lineages mid-review (a session
handoff/resume), which resets the claim-scoped post count and widens
the gap further.

The counted quantity therefore ran in the opposite direction from what
this section's own "Open caveat" anticipated: it structurally
undercounts the real Copilot-review cost this mechanism exists to
bound, so the cutoff did not engage for the highest-cost PRs it was
introduced to catch. This resolves that caveat (not the second or third
caveats above, which remain open) by redefining the compared quantity
in `idd-review-triage.instructions.md`'s "Round-count cutoff" section
from the claim-scoped `review-watermark` post count to the pull
request's total `copilot-pull-request-reviewer[bot]` review-submission
count, counted PR-wide regardless of claim-id lineage and fetched with
full pagination — the same proxy the original 2026-09-10 and
2026-09-15 calibrations above already used to justify `15` and then
`12`, now also used for the runtime comparison itself instead of only
for after-the-fact calibration. `deferAfterRounds`'s configured numeric
values (this repository's local `5`, and the distributed default `12`)
are unchanged; only what the number is compared against changed. The
`review-watermark` marker's own format and posting mechanism are
unchanged too — it keeps serving freshness and CI-completion gating
unaffected by this correction.

### E4/E5 adopt-now urgency defer

E4 scores each PATH A item on one axis, severity/relevance to PR
intent: **High** → Accept forced, **Low** ("minor, unrelated to PR
intent") → Reject recommended, **Medium** → judge by context. A
finding that is minor but genuinely _in scope_ is not Low under that
definition, so it lands in Medium's "judge by context" branch, and in
practice the agent accepts it because it is correct and relevant.
Every Accepted PATH A fix is a push, and E14 requests a fresh Copilot
review after every push, unless the head is settled by the low-risk tier: the
convergence verdict's lowRiskTier.tier is "low-risk", AND the helper outcome
is SATISFIED, AND copilotPending is false, AND sameHeadMarkerPresent is false,
so each such item typically buys one more
Copilot review wave, and that wave's own diff can surface new
findings.

Live-observed baseline (2026-09-24; 60 merged PRs `#3089`-`#3210`,
merged 2026-09-17..2026-09-23; checkable via `gh api
repos/kurone-kito/idd-skill/pulls/<n>/reviews` filtered to
`copilot-pull-request-reviewer[bot]`, plus `pulls/<n>/comments` for the
disposition replies): 192 Copilot reviews, 136 carrying the
`<!-- ccr-overview-v2 -->` overview (the other 56 predate it and carry
no severity). Open findings by Copilot's own severity label, counted
per appearance in a review's Open section (a carried-over finding
counts again): High 70, Medium 66, Low 67. Disposition replies per
unique finding thread (first severity seen): Copilot-Low Accepted 36,
Rejected 0, no reply 3; Medium Accepted 31, Rejected 2 — E4's
"Low → Reject recommended" branch effectively never fires. Per v2
review, keyed by its highest open severity: 11 reviews had Low-only
open findings and all 11 were followed by another Copilot review; 25
reviews whose highest open finding was Medium were also followed by
another one. Example: PR `#3147`'s Low-labelled wording findings were
Accepted with "the review correctly identified wording issues in the
F4 cleanup guidance; the pending in-scope documentation fix ...".
`critiqueLoop.deferAfterRounds` (repo value `5`) does not cover this
case: it only fires after the round threshold and only for Low items.
Its counter was fixed to count Copilot reviews (PR `#3168`, merged
2026-09-21). As of this 2026-09-24 observation, no merged PR had
reached 5 Copilot reviews, so it had never fired — most review waves
happened in rounds 1-4, before that cutoff could act.

Copilot's severity label has no published definition, no
configuration, and no API field: labels were introduced 2026-05-12
("Copilot code review: Comment experience improvements") and the
grouped overview (Open / Resolved since last review / Previously
missed, each finding with a severity and a `#discussion_r<id>` link)
on 2026-09-18 ("Copilot code review: An improved review experience"),
both per the GitHub changelog. The label is readable only from the
overview review body's `alt="<Level> severity"` image text next to
each finding's `#discussion_r<id>` anchor; it is absent from inline
comment bodies and from pre-v2 reviews, and exists only for Copilot
(not CodeRabbit or Codex). A "Previously missed" finding carries a
severity but no `#discussion_r<id>` link, since it is not an inline
thread. So the agent's own E4 tier stays authoritative, and Copilot's
label can only act as a floor for defer eligibility.

Of the 33 unique Copilot-Medium finding titles in the window, most
report shipped-behavior defects (fail-closed gaps, races, wrong
comparisons; for example PR `#3154`, PR `#3156`, PR `#3160`), which
stay adopt-now under condition (c). PR `#3210`'s two Medium findings
were regressions of that PR's own rewrite, so condition (a) keeps them
adopt-now. The deferrable Medium subset is mainly extra-test-coverage
requests (for example PR `#3154` "Test occupied, absent, and prunable
worktree results", PR `#3160` "Add end-to-end PR repair coverage") and
terminology or clarity fixes (for example PR `#3149` "Align
missing-input error with canonical --issue/--issues terminology"), so
the Medium half of the ceiling is expected to save fewer waves than
the Low half. Ceiling, stated honestly: 28 of the 136 v2 reviews had
no open findings yet were still followed by another review (sync
merges, other-bot fixes) — this trigger does not touch those.

#### Groom hearing decisions (2026-09-24, kurone-kito/idd-skill#3222)

- Add a second triage axis, "worth another Copilot review wave in this
  PR" (adopt-now urgency), and defer a finding whose adopt-now urgency
  is low to a bundled follow-up issue, the same way the round-count
  cutoff does, but from round 1.
- The severity ceiling for this new trigger is Low plus Medium (mode
  `low-and-medium`); High is never deferred under `low` or
  `low-and-medium`. This supersedes the 2026-09-10 Low-only ceiling
  **for this new trigger only**; `deferAfterRounds` itself stays
  unchanged and Low-only.
  The High ceiling is superseded for needs-decision items by
  [the needs-decision deferral entry](#needs-decision-deferral-of-review-findings-kurone-kitoidd-skill3776).
- This repository sets `critiqueLoop.deferRelaxAtRounds` to `[4, 7]`,
  because over merged pull requests #3561 to #3781 the median
  PR-wide Copilot review count was 2, while 30 reached a 4th review
  and 14 reached a 7th, so the first threshold leaves a typical pull
  request unchanged and the second acts only on the long tail.
- Keep `deferAfterRounds` as an unchanged backstop; the new rule is an
  independent trigger applying from the first E4/E5 pass.
- Apply to every PATH A actor, not only Copilot, with the agent's E4
  tier authoritative and Copilot's label recorded as evidence.
- The adopt-now allowlist is exactly (a) a regression this PR
  introduced, (b) an unmet claimed-issue acceptance criterion or
  requirement, (c) correctness, safety, or CI-stability, and (d)
  piggybacking on a push that is already certain -- condition (d)
  keeps new diff surface, and the fresh findings it can attract,
  bounded.
- Distribute as an opt-in policy key with default `off`; this
  repository opts in to `severity-tiered` as a local dogfood policy
  (`AGENTS.md`). The previous dogfood value was `low-and-medium`.
- A follow-up filed by either trigger carries the
  `review-fix-loop-cutoff` defer-source marker. The issue-authoring
  skill's Stage 2 narrow auto-release exception releases that hold
  immediately, so the deferred issue does not wait for a human
  release request. Observed 2026-09-25, issues `#3372` and `#3426`:
  both stayed under `status:authoring` until a human asked for
  release, because the phase files stopped at the Stage 1 hold.

#### E6 bundles one follow-up per pass (kurone-kito/idd-skill#3866)

E6 bundles one E5 pass's deferred items into one follow-up issue and
says not to append to it. Read alone, that is a bare rule, and a reader
may treat the append ban as a limitation to work around: a private
downstream adopter proposed one rolling follow-up per pull request on
2026-10-05 for that reason (#3222 records why the ban exists). The
narrow auto-release of a defer-source follow-up compares the live
body's SHA-256 with the `body-sha256` pinned by the first
`mode=acquire` marker. A body appended later no longer matches that
pin, so it loses the auto-release. Keep one follow-up per pass, and
create a new one for the next pass rather than appending.

#### Severity-tiered urgency (kurone-kito/idd-skill#3589)

`severity-tiered` is a third `deferByUrgency` value. It replaces the
binary adopt-now allowlist with an ordinal urgency score (`very-low`
< `low` < `medium` < `high`) beside the E4 severity. At relax step 0,
which is the whole matrix unless `critiqueLoop.deferRelaxAtRounds` is
set (see the wave-gradient subsection below), High defers only
at `very-low`. Medium, including unknown severity, defers at
`very-low`, `low`, or `medium`. Low defers at every scored urgency.
An unscored urgency does not defer. `low` and `low-and-medium` still
never defer High, so the hearing's High ceiling applies to those two
modes only. The hearing's adopt-now condition (d), piggybacking on an
already certain push, applies here too (issue `#4436`): when the
matrix gives `defer`, the agent's `resolve-review-thread --adopt-now`
turns the verdict into `keep`. Before that, `computeTriageVerdict`
(issue `#4187`) passed adopt-now as false and no flag could change it,
so (d) never reached a verdict; the issue `#4188` worker report
recorded the gap. The maintainer chose this rule in the Groom hearing
of 2026-10-18. This repository moved its dogfood
value from `low-and-medium` to `severity-tiered`.

PR #3550 and PR #3574 motivated the High cell as context only; neither
is a dependency. On 2026-09-28 those pull requests had review
submissions on many distinct commits: PR #3550 had Copilot on 94,
Codex on 79, and CodeRabbit on 4; PR #3574 had Copilot on 95, Codex on
82, and CodeRabbit on 4. Those counts show repeated re-evaluation.
They are not the number of unique findings, and they carry no
severity breakdown or per-finding marginal wave cost, so they cannot
show how often a High finding was truly `very-low` urgency.

Two review-history observations shaped the wording instead. Copilot's
overview on PR #3550 reported no findings on `fcc6e1620` before Codex
reported three safety findings on that same commit, so E4/E5 must
inspect every actionable PATH A finding even when an overview is
empty. PR #3574 drew repeated Medium correctness findings during its
review cycle.

#### Wave-gradient urgency defer (kurone-kito/idd-skill#3796)

`critiqueLoop.deferRelaxAtRounds` adds an optional wave gradient to
`severity-tiered`. Before the gradient, the matrix above was the same at
every review wave, and the only round-dependent trigger,
`deferAfterRounds`, was Low-only, so the matrix itself never relaxed as a
pull request accumulated review waves.

Observed 2026-10-05 on kurone-kito/setup.ubuntu#201, an adopter re-import
of the v0.14.0 template (figures at head `25e3d5e`): 32 commits, 11
reviewed heads, 28 bot reviews and 74 review threads, open for about 12
hours at that head, with no finding deferred (its description records no
follow-up issue). Five earlier template re-imports in that repository
(#62, #101, #126, #154, #189) merged after 1 to 4 heads. Of the 74
threads, 26 were created or exposed by the pull request's own edits (one
configured-branch inconsistency was reported site by site over six
heads), and the first head already drew threads at the usual density (2.4
per 1,000 diff lines, against 0.4 to 2.8 before). The instruction text a
finding points at is the shipped behavior of an instruction repository,
so adopt-now (c) rates most such findings `high` urgency, and without
the gradient Medium or High findings of `high` urgency never defer
however many waves have passed.

Where the thresholds sit. Over the 100 merged pull requests numbered #3561
to #3781 (merged 2026-09-27 to 2026-10-05), the PR-wide Copilot review
count had a median of 2; 30 reached a 4th review, 25 a 5th, 14 a 7th and
10 a 9th, and the largest was 111 (#3574, counted through the REST
endpoint, because the GraphQL listing caps a pull request's reviews at
100 nodes, so a heavily reviewed pull request can come out too low there,
though never a threshold count). A gradient that starts at the 4th review
leaves a typical pull request unchanged and acts only on the long tail,
which is why `[4, 7]` is the recommended value.

Maintainer decision (Groom hearing, 2026-10-05): add a wave gradient to
`severity-tiered`, with thresholds that are PR-wide Copilot review counts,
two steps at most, and at the final step never defer a High-tier finding
of `high` urgency or a safety-class finding. The convergence-aware extra
step and this repository's own opt-in are separate issues in the same
roadmap. The normative rule is in
[Wave-gradient urgency defer](idd-review-policy-profiles.md#wave-gradient-urgency-defer).

Choices made while implementing, outside the hearing outcomes (which
named only the final step): the High-tier `high` urgency and safety-class
exclusion applies from step 1, and not at step 0, so a safety-class
Low-tier finding still defers at step 0 as it does today and an absent
field changes nothing. The safety class cites items 1, 2 and 4 of the
needs-decision stop test and leaves out item 3, the instruction or helper
contradiction, because most findings in an instruction repository would
match it and the gradient would never act. The exclusions govern the
`deferByUrgency` trigger only; `deferAfterRounds` is unchanged, as the
scope limits of issue `#3796` say. The consequence to know: from
step 1 on, a Medium-tier finding of `high` urgency that rests on adopt-now
condition (a), (b) or (c) but is not safety class defers to the bundled
follow-up.

Worked example with `[4, 7]`. The columns after the step show whether one
example finding defers (`defers`) or stays in the loop (`stays`): a
Low-tier finding of `high` urgency, a Medium-tier finding of `high`
urgency that is not safety class, a High-tier finding of `medium`
urgency, a High-tier finding of `high` urgency, and a safety-class
Low-tier finding of `low` urgency.

| Copilot reviews | Step | Low, `high` | Medium, `high` | High, `medium` | High, `high` | Safety class, Low, `low` |
| --------------- | ---- | ----------- | -------------- | -------------- | ------------ | ------------------------ |
| 1               | 0    | `defers`    | `stays`        | `stays`        | `stays`      | `defers`                 |
| 2               | 0    | `defers`    | `stays`        | `stays`        | `stays`      | `defers`                 |
| 3               | 0    | `defers`    | `stays`        | `stays`        | `stays`      | `defers`                 |
| 4               | 1    | `defers`    | `defers`       | `stays`        | `stays`      | `stays`                  |
| 5               | 1    | `defers`    | `defers`       | `stays`        | `stays`      | `stays`                  |
| 6               | 1    | `defers`    | `defers`       | `stays`        | `stays`      | `stays`                  |
| 7               | 2    | `defers`    | `defers`       | `defers`       | `stays`      | `stays`                  |
| 8               | 2    | `defers`    | `defers`       | `defers`       | `stays`      | `stays`                  |
| 9               | 2    | `defers`    | `defers`       | `defers`       | `stays`      | `stays`                  |
| 10              | 2    | `defers`    | `defers`       | `defers`       | `stays`      | `stays`                  |
| 11              | 2    | `defers`    | `defers`       | `defers`       | `stays`      | `stays`                  |

Count 4 is the first at which the Medium-tier finding of `high` urgency
defers, and count 7 is the first at which the High-tier finding of
`medium` urgency does; the safety-class finding defers only at step 0.

##### Converged extra step (kurone-kito/idd-skill#3797)

The count step does nothing at the first or second review. Observed
2026-10-05 on kurone-kito/setup.ubuntu#201, in the same reading as the
wave-gradient section above (figures at head `25e3d5e`). At head
`4af1831`, Copilot's overview reported no findings and no inline
comments, a Codex thread was open beside it, and the fix was another
push. That head was Copilot's 10th review, so under `[4, 7]` the count
step was already 2 and convergence would have added nothing. The case
that matters is a low review count. The opposite head in that reading,
`2cb41a0`, had no findings but carried 5 suppressed comments that were
never acknowledged, so `converged` stays false and the extra step does
not apply.

Maintainer decision (Groom hearing, 2026-10-05): treat a converged
advisory gate as one extra relax step, capped at 2. The declined
alternative, jumping to the final step on convergence, would also defer
a High-tier finding of `medium` urgency at the first review. The extra
step applies only when `reviewPolicy` is absent or `copilot-advisory`.
Any other advisory-convergence result adds nothing: the helper is
unavailable, the command fails, the output does not parse, `converged`
is absent or not exactly true, or `prHeadSha` differs from the head
stored at E1. A one-threshold array such as `[4]` plus convergence
reaches step 2, which is above that array's own final step.

Replay with `[4, 7]`. The three findings are a non-Copilot Medium-tier
finding of `high` urgency, a High-tier finding of `high` urgency, and a
safety-class finding.

| Case                                              | Count | `converged` | Step | Medium, `high` | High, `high` | Safety class | Clause                          |
| ------------------------------------------------- | ----- | ----------- | ---- | -------------- | ------------ | ------------ | ------------------------------- |
| Copilot converged on HEAD, no suppressed comments | 1     | true        | 1    | `defers`       | `stays`      | `stays`      | `step 1; converged <short-sha>` |
| Suppressed comments not yet acknowledged          | 1     | false       | 0    | `stays`        | `stays`      | `defers`     | no `converged` token            |
| Count of 7 or more                                | 7     | true        | 2    | `defers`       | `stays`      | `stays`      | `step 2`, no `converged` token  |

At count 1 with convergence, the Medium-tier finding of `high` urgency
is deferred at step 1 and the clause is
`step 1; converged <short-sha>`. The High-tier finding of `high`
urgency and the safety-class finding are not deferred. When Copilot's
suppressed comments are not yet acknowledged, `converged` is false and
there is no extra step. At a count of 7 or more the count step is
already 2, so convergence adds nothing and the clause carries no
`converged` token.

Decision record (2026-10-10, issue `#3869`): adopt-now clause (a) relied on
the word "regression" without defining it. For a narrowing or release-import
pull request, each completeness gap in the narrower matcher reads as a
regression, so the clause swallows the deferral. The maintainer decision
(Groom hearing) defines the term once in `idd-review-policy-profiles.md`
under "What counts as a regression": a regression is a behavior the claimed
issue's acceptance criteria require to keep working or, where those are
silent and the pull request does not intend to change it, a behavior of the
merge base. For a narrowing or import pull request, a gap in the narrower
behavior is a regression only when a stated acceptance criterion enumerates
it. The needs-decision route uses the same definition. The trade-off is that
an unlisted gap in a narrowing pull request stays deferrable, so the
acceptance criteria are the lever for making such a gap adopt-now.

#### Review-loop audit (2026-10-13)

The figures in this subsection were measured on 2026-10-14 from GitHub
pull request and review data and from the git history at `origin/main`
commit `5bcea4d4a`. Item 4 is a sample classification, with the categories
defined in that item.

1. Cohort: the 100 merged pull requests of kurone-kito/idd-skill that
   are numbered 3936 to 4158 and were merged at or before
   2026-10-13T06:58:55Z, the merge time of pull request 4157. The rule
   fixes the cohort, so later merges do not change it. The first merge in
   the cohort is at 2026-10-09T06:40:05Z and the last at
   2026-10-13T06:58:55Z. The members are:
   3936, 3937, 3938, 3940, 3962, 3963, 3964, 3965, 3966, 3967, 3968,
   3969, 3971, 3976, 3977, 3979, 3980, 3981, 3983, 3985, 3986, 3988,
   3989, 3990, 3991, 3992, 3993, 3994, 3995, 3996, 3997, 3999, 4000,
   4001, 4002, 4003, 4004, 4005, 4016, 4017, 4018, 4020, 4023, 4024,
   4026, 4027, 4028, 4029, 4030, 4031, 4036, 4038, 4039, 4040, 4041,
   4043, 4044, 4045, 4047, 4048, 4052, 4055, 4056, 4057, 4058, 4060,
   4061, 4062, 4068, 4069, 4072, 4074, 4076, 4077, 4078, 4091, 4092,
   4096, 4100, 4102, 4103, 4105, 4125, 4126, 4131, 4134, 4135, 4137,
   4140, 4141, 4143, 4144, 4145, 4146, 4149, 4151, 4152, 4154, 4157,
   4158;
   that is 100 pull requests. A pull request's relax step comes from its
   Copilot review count alone: step 0 below 4 reviews, step 1 at 4 to 6,
   and step 2 at 7 or more, which is the `[4, 7]` threshold list without
   an advisory-convergence raise.
2. Deferral replies in the cohort of item 1, written in the policy's
   deferral form: six replies on four pull requests. Pull request #4043 has
   one review-thread reply. Pull request #3966 has two conversation replies,
   pull request #4044 has two conversation replies, and pull request #3971
   has one reply within a conversation comment. By review count, pull
   request #4043 is at step 0 with 2 reviews, pull request #4044 at step 1
   with 4, pull request #3966 at step 2 with 16, and pull request #3971 at
   step 2 with 32. Five of the six replies follow Low findings. The sixth,
   on pull request #3971, records no tier: it carries only a round-count
   clause, "round 5/5". Across the cohort, 64 pull requests are at step 0,
   16 at step 1, and 20 at step 2. The 20 at step 2 have 358 review-thread
   replies that begin with `**Accepted**`. Conversation replies are not in
   that count. Of 535 review-thread replies in the cohort that begin with
   `**Accepted**` or `**Rejected**`, one records an urgency: the reply on
   pull request #4043. The two conversation replies that record urgencies,
   on pull request #3966 and on pull request #4044, are outside that count.
3. On `origin/main` at `5bcea4d4a`, `decideUrgencyDefer` and
   `relaxStepClauseParts` in `src/scripts/policy-helpers.mts` have no
   runtime caller. `relaxStepForReviewCount` in the same file is called
   by `src/scripts/resolve-review-thread.mts`, which commit `4da6d5595`
   added.
4. Accepted Copilot findings at step 1 or later in the cohort of item 1: 293
   in all, 45 at step 1 and 248 at step 2. A sample of 45 was drawn on
   2026-10-14: 7 from the step 1 findings and 38 from the step 2 findings,
   taking the first items of each stratum in SHA-256 order of the finding's
   comment id. A read-only reviewer that had not seen these counts
   classified each finding once: safety 21, correctness 19, tests 2, wording
   3, naming 0, maintainability 0. Safety covers an unsafe or wrong
   operation, a bypassed guard, a false pass, a permission or secret
   problem, or a CI-stability failure. Correctness covers any other wrong
   behaviour, output, condition, or contract. Tests covers test coverage or
   test code only. Maintainability covers local structure with no behaviour
   change. Naming covers identifiers, file names, flags, labels, and
   headings. Wording covers prose and formatting with no behaviour change.
   This is a sample estimate, not a measurement. The categories are not the
   repository's triage fingerprint classes, and the line between safety and
   correctness is a judgement.
5. Pull request size in the cohort of item 1. Changed lines are the
   additions plus deletions that GitHub reports for each pull request at
   merge. The 64 pull requests with at most 3 Copilot reviews have a median
   of 122.5 changed lines, and the 20 with 7 or more have a median of 967.5.
   Measured at the first Copilot review (the reviewed commit against its
   merge base with main) for the same two groups, the medians are 123.5 and
   492.5. Spearman correlation between changed lines at merge and Copilot
   review count over all 100: 0.57. The earlier 2026-10-13 measurement
   reported 106 and 541 lines at the first review, a median of 724 lines of
   fixes after it, and a Spearman value of 0.54, on samples of 20 pull
   requests. Those values do not reproduce on this cohort. The 20 pull
   requests with 7 or more reviews are the whole group of that size here,
   and by the method above their first-review median is 492.5, not 541. The
   earlier group of 20 with at most 3 reviews is not identified in the
   repository, so its 106 cannot be checked. The method behind the 724 and
   the 0.54 is not recorded, so neither is carried forward.
6. Of 181 later-wave findings in the 12 longest pull requests of the cohort,
   83 (46%) were within 3 lines of the previous fix, 52 elsewhere in the
   same file, and 46 in files the previous fix did not touch. The 12 longest
   are the pull requests with the most Copilot reviews, with ties going to
   the higher number: 3971, 3981, 4041, 4077, 3966, 4030, 4018, 4000, 3977,
   3938, 4058 and 3997. A later-wave finding is an inline Copilot comment in
   a review after the first Copilot review. The previous fix is the diff
   from the previous Copilot review's commit to this review's commit. A
   finding is within 3 lines when its last line is within 3 lines of a line
   that diff changes. Re-derived on 2026-10-14 from the cohort in item 1,
   and the counts agree with the earlier figures.
7. Authored effort and loop length in the cohort, by the effort marker
   on the issue that each pull request's branch names: `L` 8 pull
   requests, 6 with 7 or more Copilot reviews, median 8.5; `M` 35, 5,
   median 2; `S` 33, 2, median 2. The 24 pull requests whose issue has
   no effort marker include 7 with 7 or more reviews, so the 20 at step
   2 are 6 `L`, 5 `M`, 2 `S` and 7 without a marker.
8. Copilot's review overview changed twice. The measurements come from every
   Copilot review on pull requests updated between 2026-10-03 and
   2026-10-12. The `Open (N)` header was last seen on 2026-10-07T05:04:09Z
   (pull request #3783), and the `N open findings` header was first seen on
   2026-10-07T18:17:30Z (pull request #3782). Within the cohort, pull
   request #3940 still used relative item links, as `(#discussion_rN)`, at
   2026-10-09T09:41:37Z, and the first absolute item link is in pull
   request #3962 at 2026-10-09T17:20:37Z. Across all reviews measured here,
   relative links last appear in pull request #3851 at 2026-10-09T15:21:12Z,
   and absolute links first appear in that pull request at
   2026-10-09T16:59:13Z. At the revision this branch was based on,
   2897c0c1c, `copilot-overview-sections.mts` recognized only the `Open (N)`
   section header, and its item pattern matched only relative links. A
   section with an `N open findings` header and absolute links therefore
   produced no item and no unparsed reason, so `copilot-review-wave-audit`
   counted the review as clean. The audit reported no open-finding
   appearances in any of the 431 reviews of the cohort, and flagged none as
   unparsed. The headers of those reviews sum to 442 open findings. That is
   a sum over reviews, so an item open in several reviews is counted once
   for each review. Main at `5bcea4d4a` recognizes both headers (commit
   `05ac23927`, issue #4184), and its parser returns 442 open items for the
   same 431 review bodies.

Roadmap kurone-kito/idd-skill#4182 responds to this audit.

On 2026-11-03, workflow-dispatch run
[41655706076](https://github.com/kurone-kito/idd-skill/actions/runs/41655706076)
passed for the complete UTC window 2026-10-26 through 2026-11-01 on `main`
at `c716e88b1716434cd9268674ca39b5450b1a759f`. It audited 89 merged pull
requests. All 186 accepted, deferred, or rejected Copilot finding threads
carried a `Triage:` line (186/186, 100%). The audit found no unparsed Copilot
reviews, malformed `Triage:` lines, or recorded triage contradictions.

### Needs-decision deferral of review findings (kurone-kito/idd-skill#3776)

The review loop stops for a person at several points: the
`Awaiting maintainer decision` hold for an inconclusive item and for a
CODEOWNER or required-reviewer source (E5, E6), the E10 no-progress
hold, and the Tier 2 and Tier 3 stops. Each stop lands where an
autonomous session is least likely to have anyone to ask. Observed
2026-10-05, second-hand: the maintainer reported that agents in recently
imported adopter projects increasingly stop in the E phase to ask the
operator about serious or hard-to-judge review findings (the adopter
repositories are not named). Observed earlier in this repository:
issue #2767 (PR #2840) ran 27 review rounds and ended only when the
operator accepted three residual findings and filed issue #2865, as the
Tier 3 example in "Review-fix escalation examples" records.

Decision (maintainer ruling, 2026-10-05, roadmap #3776): when a finding
needs a person's judgment and merging the pull request as it stands
cannot do the damage listed in the stop test below, the session records
the question as a `needs-decision` follow-up issue, answers the finding,
resolves its thread as the selected profile allows, and keeps going. It
applies at E5, E6 and the three review-fix stops, for advisory bots,
critique-pass findings and people holding none of the actor-permission
cap's standing. It is on by default, with
`critiqueLoop.deferNeedsDecision` as the off switch. The rule itself is
in the "Needs-decision deferral" section of
`idd-review-policy-profiles.md`; the instructions carry only pointers
that end in today's stop.

The stop test, and why each item is in it. Judged assuming the finding
is correct, the session still stops when merging as it stands would:

1. leave the development branch's CI red or the pull request
   unmergeable, because a deferral must not trade a known failure for a
   backlog item, and nobody can be asked later in the same loop;
2. leave the defect in claim, lock, merge-gate, security or
   secret-handling, or data-destroying code or behavior, of the loop or
   of the project, because those are the places where a wrong merge does
   damage a revert may not repair, and where the protection that
   issue #1933 gave a valid high-severity report matters most;
3. ship an instruction or helper contradiction that would misguide the
   next session's agent, because the damage repeats in every later
   session rather than staying in one pull request; or
4. be impossible to reverse in a follow-up pull request, because a
   follow-up can only repair what a pull request can still change.

What it overrides, for this narrow class only. First, the
repository-owner-confirmed rule recorded with issue #2863 that Medium
and High findings stay fully blocking; the urgency triggers of
issues #3222 and #3589 had already relaxed it in narrow cases. Second,
issue #1933's routing of an inconclusive claim to the
`Awaiting maintainer decision` hold so that a valid high-severity report
is never silently resolved. The route keeps what issue #1933 protected:
the reply must name the unavailable check, and the follow-up must record
the claim as unverified. An agent may now redirect a finding that only a
maintainer could redirect before.

Declined alternatives:

- Resolving a CODEOWNER or required-reviewer thread unilaterally: it
  removes the person the repository named, so that source, and any
  person holding Triage, Write, Maintain or Admin standing, stays
  outside the route.
- Making the follow-up `Blocked by` the pull request instead of the
  claimed issue: a pull request number unblocks the follow-up when the
  pull request closes unmerged, while the claimed issue stays open in
  that case.
- Asking the operator in the session: that is the stop this route
  replaces.
- A new doc for the rule: registering it adds lines to the generated
  blocks of two onboarding files, and the two onboarding bundles that
  contain them had 3 B and 33 B of headroom, so the rule is a new
  section of an existing doc.

Moving a normative rule out of an instruction file into a doc is a
deliberate choice forced by the byte budget: the review bundles sit near
their ceiling, and each pointer is a way out of an existing stop, so a
session that does not read the doc behaves as before. The route is a
distinct rule, not a trigger of the E5 Defer rule, whose exclusions and
unit tests stay as they are.

Cap: the fourth distinct follow-up filed from one pull request holds as
before. It bounds over-deferral by a weak model and the backlog that
F3's deferred-follow-up search reads (preventive; no observed incident
yet).

### review-ack worked example

A review posts a regular-comment finding plus a suppressed one.
Disposition the regular-comment finding normally (`**Rejected** —
verified placeholders-only`), then also post `review-ack:
claude-code-1a2b3c4d 4b825dc642cb6eb9a060e54bf8d69288fbee4904
2026-08-19T00:10:00Z` (plain text, no HTML comment) to cover the
suppressed one — the regular-comment rejection alone never sets
`converged`, and this is not a license to skip **AW6** or the fix flow
when the suppressed finding needs a code change.

## Advisory wait

### AW3-S vs AW3-R: why two recovery paths

`AW3-R` fires only once the pending Copilot request is already proven
to cover HEAD (`COPILOT_PENDING_COVERS_HEAD = true`) and just needs a
missing marker anchored. PR #1562 identified the opposite, unproven
case — a pending request whose association with current HEAD cannot
yet be confirmed — which `AW3-R`'s marker-only path cannot resolve,
since there is nothing yet to anchor. `#1571` adds `AW3-S`'s bounded
remove/re-request/verify/mark cycle for that case, deliberately capped
far below the ordinary `REQUEST_CAP` (30) by an independent per-HEAD
recovery-cycle budget (default 2), because each cycle mutates live
reviewer state (remove + re-request) rather than merely posting a
marker.

### Terminal Copilot stall-recovery contract: why a separate signal

`#1572` introduces `COPILOT_UNAVAILABLE` as a signal structurally
independent from every existing advisory-satisfied field, rather than
folding terminal unavailability into `outcome`/`f3Outcome` directly.
Keeping it independent means a future readiness rollup can consume it
without risking a silent, accidental widening of what already counts
as "advisory satisfied" — the terminal signal only ever unlocks a
maintainer waiver path, never merge readiness on its own. `AW3-S`'s
`"cap-exhausted"` classification deliberately does not by itself prove
`COPILOT_UNAVAILABLE`: a HEAD can exhaust its recovery-cycle budget
while the terminal window has not yet elapsed, or while a fresh
same-HEAD review has since landed — either fact alone would make an
immediate terminal declaration premature.

### Non-Copilot advisory convergence is intentionally not a merge gate

Issue #909 (2026-06-17) decided the Copilot advisory-wait / convergence
protocol stays **Copilot-only** in this repository's configuration,
where Copilot is the configured `advisoryWait.primaryBotLogin`; the
configured secondary, non-primary `advisoryBotLogins` (e.g.
`coderabbitai[bot]`, `chatgpt-codex-connector[bot]`) get no equivalent
merge-blocking required check. (A repository using the `external-bot`
profile to route `advisoryWait.primaryBotLogin` to a non-Copilot bot
instead would gate on that bot's convergence the same way — this
reaffirmation is scoped to the non-primary advisory bots, not to
"non-Copilot" as a fixed identity.) #899 recorded the deliberate
scope and its two-part
safety net: **pre-merge**, the E1 activity-universe snapshot plus
`review-watermark` delta catches a late finding before merge by
forcing a return to E1 when the F2/F3 pre-merge gate detects new
activity; **post-merge**, the #931 merged-PR unresolved-feedback
sweep (`scripts/merged-pr-feedback-sweep.mjs`) — a manually-invoked,
read-only detector whose output an operator feeds into fresh issue
authoring, not an automatic recovery path. It surfaces two kinds of
item: (1) a top-level regular comment or `CHANGES_REQUESTED` review
body with **no later** IDD disposition anywhere on the PR
(`collectUnaddressedComments` compares each item's timestamp against
a single global `latestDispositionAt` cutoff, not a per-item reply
check, so an item posted before the latest disposition counts as
"addressed" even when that disposition was for something else
entirely, including a disposition reply found inside a review thread —
the global cutoff folds those in even though `collectUnaddressedComments`'s
own output only ever lists top-level comments and review bodies, never
thread items); and (2) any review thread still **unresolved** at merge
time and not opened by an IDD agent itself, regardless of whether it
carries a disposition reply (`collectUnresolvedThreads` filters on
resolution state and origin-comment author, flagging
`dispositioned: true`/`false` either way). Symmetrically, the sweep
has **no backstop** for: a comment or review body with _any_ later
disposition, correct or not; a thread an IDD agent itself opened; or a
review thread that was **resolved** — whether with a correct
disposition, a false disposition, or no disposition reply at all.
Resolving a thread removes it from `collectUnresolvedThreads`
outright.

Issue #1352 re-opened the question after #1341/#1342 shipped
`idd-advisory-convergence` as a trusted-checkout required CI check for
the Copilot dimension, and after a 2026-07-13 weak-model structural
audit found a concrete non-Copilot fail-open: E6 can mis-classify a
CodeRabbit/Codex **non-review notice** (rate-limit, "usage limits
reached", queued) as a completed clean review, and E7's disposition
verifier validates the model's own self-report rather than live
GitHub — so an omitted or false disposition passes. Under
`fully_autonomous_merge`, that path can reach merge without a
GitHub-side block.

The maintainer **reaffirmed #909** on #1352 (2026-07-14): the
operational objections are unchanged and still outweigh a hard gate —
non-Copilot bots are capricious (a run may post nothing at all, and
CodeRabbit's first post is often a PR summary rather than actionable
findings), re-review is mention-only with no clean per-HEAD completion
signal, and pinging a bot risks waking a lenient reviewer mid-merge.
The E6 mis-classification and E7 self-attested-disposition path are
therefore recorded as an **accepted risk** under
`fully_autonomous_merge`, not a defect — the pre-merge snapshot net
still catches a late-arriving finding before merge, but a false
disposition it already produced has no #931 sweep backstop (see
above), same as #909 originally decided to accept. A future
weak-model audit that re-discovers this fail-open should treat it as
a decided trade-off — see #909, #899, #931, #1352 — rather than
re-filing it.

## CI

### 404-vs-403 ambiguity on branch-protection/ruleset reads

None of the three required-check-discovery endpoints (branch
protection, ruleset list, ruleset detail) documents `403` as a possible
response at all: the branch-protection reference lists only
`200`/`404`
(<https://docs.github.com/en/rest/branches/branch-protection#get-branch-protection>),
and the ruleset-list/ruleset-detail references list only
`200`/`404`/`500`
(<https://docs.github.com/en/rest/repos/rules#get-all-repository-rulesets>,
<https://docs.github.com/en/rest/repos/rules#get-a-repository-ruleset>).
GitHub's own REST troubleshooting guide documents this as general API
behavior: a `404` on a private resource substitutes for `403` to avoid
confirming the resource's existence, and insufficient token scope is a
listed cause of a `404` on a resource that actually exists
(<https://docs.github.com/en/rest/using-the-rest-api/troubleshooting-the-rest-api#404-not-found-for-an-existing-resource>).
Because these endpoints never document `403`, a `404` on any of them
is structurally ambiguous between "genuinely nothing configured" and
"the token cannot read this" — the response body cannot resolve that
ambiguity, and an actor's collaborator role cannot either (role is not
proof the caller's own token carries the scope the endpoint requires).
kurone-kito/idd-skill#1377 is why
`idd-ci.instructions.md`'s Required-check discovery step 4 treats every
`404` on these reads exactly like a `403` unless the repository opts
out via `ciGate.trustEmptyProtectionReads: true`.

### Rulesets-API write-side 404 for `gh`-CLI-default-OAuth-App tokens

kurone-kito/idd-skill#3080 (2026-09-17) recorded a separate,
write-side finding from the read-side ambiguity documented above:
`PATCH /repos/{owner}/{repo}/rulesets/{id}` can 404 for a
`gh`-CLI-default-OAuth-App-authenticated token even with confirmed
`admin: true` permission and a successful `GET` on the identical
resource immediately before the `PATCH`. The classic
`PUT /repos/{owner}/{repo}/branches/{branch}/protection` endpoint
remains a working fallback for the equivalent write with the same
token. This was observed specifically with the `gh` CLI's default
OAuth App token; whether a fine-grained PAT or a GitHub App
installation token behaves differently was not tested, and is left as
an open question rather than asserted either way. idd-skill ships no
helper or documented procedure that writes a ruleset via the REST API
today, so this is a defensive documentation note rather than a
functional gap.

## Pre-merge

### The non-advisory pre-merge dimensions are model-attested, not GitHub-side enforced

F2's pre-merge condition check (`idd-pre-merge.instructions.md`) and
F3's merge-time re-verification (`idd-merge.instructions.md`) gate
claim ownership/freshness, late non-Copilot review currency,
non-Copilot unresolved threads, and `dispositionEvidence` completeness
through the `computePreMergeReadinessBlockers` rollup
(`scripts/protocol-helpers.mjs`) — called directly by
`scripts/idd-merge-execute.mjs`, and reproduced in the same
`{ ready, blockers }` shape by `scripts/pre-merge-readiness.mjs`'s
`buildPreMergeReadinessSummary`. Unreplied comments are a separate
case: `unrepliedComments` deliberately does not feed that deterministic
rollup, so this dimension is gated only by the written F2 checklist.
None of these dimensions has a dedicated GitHub-side required check
backing it — unlike the Copilot advisory-convergence dimension,
promoted to a trusted-checkout required check by #1341/#1342. (A repo
that separately turns on GitHub's branch-protection conversation-
resolution requirement gets GitHub-side enforcement for the
unresolved-threads dimension specifically, as a side effect of that
unrelated setting — see the conversation-resolution exception in
`idd-pre-merge.instructions.md` — but that is opt-in and not part of
this reaffirmed posture.)

The helper is explicitly allowed to be **discarded**: F2 states that
when helper execution fails, its output is invalid, or live GitHub
state disagrees with it, the session discards the helper output and
falls back to a direct live fetch plus the written prose rules. #1353
asked whether that posture should gain a session-aware GitHub-side
backstop, given a weak model can reach `gh pr merge` via the
self-attested prose path without the deterministic verdict actually
forcing the block.

The maintainer **reaffirmed** on #1353 (2026-07-14): the
helper-Preferred-plus-F2/F3-checklist posture stays the end state; no
session-aware required check is added. The "discard on
unavailable/invalid/conflict → prose fallback" clause is a deliberate
adopter-resilience valve (the helper runtime is optional per
`docs/idd-helper-scripts.md`, and a pure PR-level required check
cannot see a session's live `claim-id`/`agent-id` context the way the
model-run helper can). A full session-aware required check would also
fight the deliberate `pull_request`-only CI topology (#832 dropped
the redundant `push`-triggered runs; for this repository's own
PR-triggered runs, `lint`/`pnpm-boundary`/`idd-doctor` run against
GitHub's synthetic PR merge-ref checkout — not the literal PR head
SHA — and never independently re-check the actual merge commit that
lands on `main`; `pnpm-boundary` also keeps a `workflow_call` trigger
for downstream reusable-workflow callers, which runs against the
caller's own ref instead) and #993's existing F3 checklist
hardening.
Under `fully_autonomous_merge` this is an **accepted risk**; adopter
repos on `human_merge` retain a human as the backstop the autonomous
path lacks, and repos on `separate_merge_agent` substitute a second,
independently-invoked trusted session for that final gate instead of a
human (`docs/permissions.md`). A future weak-model audit that
re-discovers this fail-open should treat it as a decided trade-off —
see #832, #993, #1341, #1342, #1353 — rather than re-filing it.

### F4 checks that the closing set is closed before it releases the claim

F4 step 1 closes the closing set's issues explicitly only when
`{development-branch}` is not the default branch. For the default branch
it relies on GitHub closing each linked issue at merge, and step 7 used
to post `unclaimed-by` without checking that GitHub had done so
(observed 2026-09-30).

Of the nine pull requests merged that day, each with a `Closes #N` line
in its body, four closed their issue within 2 s of the merge
(#3604, #3614, #3612, #3613) and five did not. An IDD session closed
each of the five by hand with a `Merged via #N` comment, 135 to 481 s
after the merge: #3624 (PR #3632, 135 s), #3617 (PR #3618, 189 s), #3592
(PR #3603, 193 s), #3597 (PR #3605, 462 s) and #3585 (PR #3610, 481 s).
The day before, all nine pull requests with closing references that
merged closed their issue within 2 s. No late auto-close was observed
for the five, and the cause is not established: the current
`closingIssuesReferences` of every one of the nine lists its issue, and
the bodies show no difference. One unconfirmed lead, from the sessions'
own notes and not visible on GitHub: for #3632 the reference registered
only about two hours after the PR was created and shortly before the
merge, and for #3618 about a minute after a body edit; whether the other
three registered late is not known.

Each session improvised the same repair at a different point of its run
(for #3597 and #3624 after `unclaimed-by`; for #3617, #3592 and #3585
before it), because nothing in F4 asked for it. Step 7 now reads each
closing-set issue's state once, closes an open one as step 1 does, and
holds without posting `unclaimed-by` when the read or the close fails,
right before it releases the claim. The check lives in step 7 and not
step 1 because step 1 is skipped on a resume for a default branch while
step 7 runs on every resume that still holds the claim, and running last
also gives GitHub's own auto-close time to fire first. It is a single
read, never a wait or a poll. The digest upsert stays first, so a failed
close leaves the digest at `F4 complete` with the claim held; a resume
re-runs steps 4-7, where the upsert reports `noop` and the check runs
again. The exposure is small (an open, unclaimed, already-merged issue
is mostly caught by A4.5's supersession signals; the one documented
window is about three minutes, for #3597), so the rule rests on the
repeated hand repairs, not on the window.

### F4 verifies the PR digest before it releases the claim

Observed 2026-10-02 while completing kurone-kito/idd-skill#3728:
pull request [`kurone-kito/idd-skill#3730`](https://github.com/kurone-kito/idd-skill/pull/3730)
merged at `9113400ec41ab0a05e406a0621509a9f75acdfd2`, but its
live PR digest still said `F2 merge readiness`. F4 wrote the claimed
issue's digest as complete and posted `unclaimed-by`; a later dry-run of
`live-status-digest --pr 3730` returned `update`, while the normal claim
gate no longer allowed repair after release. An earlier F4 check alone
therefore leaves no ordinary repair path when the PR digest is still
stale at the release boundary.

F4 now repeats the PR-digest check after worktree and branch cleanup,
before writing the issue's completion digest or releasing the claim. A
two-parent merge derives the candidate head from parent 2. On a
`human_merge` resume, F2.5 did not write an F3 digest, so F4 repairs it
after cleanup from independently proven merge evidence. For a
one-parent squash/rebase, F4 carries the latest trusted same-claim F2
watermark SHA before comment cleanup can minimize its marker, and
captures the branch tip before removing the worktree. The values stay
separate: the watermark identifies the reviewed snapshot, and the branch
tip binds local cleanup. F4 derives the merged PR head independently and
compares it with the live `.head.sha`. The
digest cannot supply its own head proof. These inputs were added after
review found cleanup could otherwise remove the
only proof sources, the merged-PR resume route skipped F2 capture, the
detail guide omitted that step, the branch-tip proof was only in the
prior session's memory after branch deletion, resumed F4 could repeat
cleanup against absent worktrees and refs, and the provider view omitted
commit parents (PR `#3741` review comments
`#4173311932`, `#4173311978`, `#4173312001`, `#4173458244`, and
`#4173461374`, `#4173600915`, `#4173683166`, and `#4173871269`; preventive,
no completed F4 failure has been observed). Missing or mismatched evidence
keeps the claim active. Repair carries the `F3 merged` phase
and one `Last checked` value through dry-run, apply, and confirmation,
with claim ownership revalidated around apply. A duplicate, failed
validation, or inconclusive result stops before either completion write,
preserving the claim as the repair authority
(kurone-kito/idd-skill#3739; preventive; no observed incident yet for
unverifiable merge-head evidence).

When GitHub auto-delete is disabled, the profile-selected
`delete-remote-branch` helper performs the expected-SHA lease deletion
and verifies the result through the permitted helper command surface
(PR `#3741` Codex review comment `#4174479403`).

### F2 and F3 require the exact pull request head before the local checks (kurone-kito/idd-skill#3802)

Before D3.5 and D3.7, F2 read the local worktree and accepted
`git merge-base --is-ancestor HEAD "$PR_HEAD_SHA"`. That test passes a
checkout that is merely behind the pull request head, so D3.5 and D3.7
could validate an older tree and miss a closing keyword or an impact
checklist change made since. F3 said the worktree is checked out at the
head "exactly" and then used the same ancestry test. Both passages said
"after fetch" without fetching, and ended in a parenthesis that never
opened (`reset on pass`) after a `git switch` clause that could never
act once the branch check had passed.

Observed 2026-10-05 on kurone-kito/setup.ubuntu#201, an adopter
re-import reviewed on 11 heads: two bots reported the ancestry test at
the first head, the pre-merge fragment at the second, and the F3 copy at
the eighth. The adopter's reviewed patch is prior art for the sequence
below.

Provenance. The reset arrived with commit `cdf1126fb` (2026-09-10,
kurone-kito/idd-skill#2749), which wrote `git fetch` plus
`git checkout`/`git reset --hard`. Its ancestry guard came nine days
later (`dc7628e7b`, `6be6d9f28` and `b0f5fdc77`, 2026-09-19,
kurone-kito/idd-skill#3125): fetch, then stop and hold if the worktree is
dirty or not an ancestor, then `git reset --hard` to the head only when
the checks still hold, because a clean HEAD ahead of the pull request
would otherwise lose unpushed commits. Two edits lost the target of that
reset (`dd06e0d22` dropped the fetch command and the reset target, and
`094c2aaae` introduced the literal `reset on pass`), so the intent, to
advance a clean branch to the head, was never stated again.

Decision (author design from that prior art and the original intent,
maintainer ruling 2026-10-05 only that verified small template defects
are fixed upstream): F2 states one sequence and F3 points at it.

1. Fetch the pull request head into a remote-tracking ref with an
   explicit refspec, behind the clone-scoped lock when workers share the
   clone. A failed fetch holds, and a stale remote-tracking ref never
   stands in for it. A fetched SHA that differs from `$PR_HEAD_SHA` means
   the pull request moved while the advisory wait ran, so the session
   returns to E1.
2. Keep the branch check and the empty-status check.
3. Run the shadow-path check before any command that moves HEAD, because
   `git merge --ff-only` overwrites an ignored file that the target tree
   tracks while `git status --porcelain` is empty. The pipeline is in the
   closing-set and impact-checklist re-verification bullet of
   [F2](../.github/instructions/idd-pre-merge.instructions.md#f2--pre-merge-condition-check).
4. Require `git rev-parse HEAD` to equal `$PR_HEAD_SHA`. A strictly
   behind HEAD advances by `git merge --ff-only` after the claim is
   re-validated, since this is a git-state mutation, and must then equal
   the head. Any other relation (ahead or diverged) holds.
5. The check never runs `git reset`, so a HEAD ahead of the pull request
   is held with its unpushed commits instead of being discarded.

Equality is tested before ancestry because `is-ancestor` is non-strict:
a HEAD equal to the head satisfies it too. The `git switch` clause is
dropped, since after the branch check it could never act.

| #   | Case                         | Outcome                          | Sentence applied                    |
| --- | ---------------------------- | -------------------------------- | ----------------------------------- |
| 1   | HEAD equals the fetched head | Proceeds, worktree untouched     | step 4, equality                    |
| 2   | Clean and strictly behind    | Advances by ff-only, then equals | step 4, ff-only after re-validation |
| 3   | HEAD ahead of the head       | Holds, commits kept              | step 4, any other relation          |
| 4   | Head moved after the fetch   | Returns to E1                    | step 1, fetched SHA comparison      |

Known limit this entry does not remove (preventive; no observed
incident yet): an ignored file `tmp` that
shadows a tracked path `tmp/f.txt` passes both shadow-path pipelines, so
`git merge --ff-only` can still replace it while `git status --porcelain`
is empty.

### F2 ignored-path rerun retains standard excludes (kurone-kito/idd-skill#4590)

Observed 2026-10-21 during D3.7's final check for
[issue #4563](https://github.com/kurone-kito/idd-skill/issues/4563) and
[PR #4582](https://github.com/kurone-kito/idd-skill/pull/4582): the
ignored-path shadow check was reconstructed with `git ls-files
--ignored`, omitting `--exclude-standard`. F2's first pipeline included
that option, but its ignored-path instruction said only "again with
`-o -i`", leaving the requirement implicit. Without the standard ignore
sources, an ignored path could escape the check.

Decision: keep `--exclude-standard` in the ignored-path rerun and spell
out the complete options as `-o -i --exclude-standard`. The
`shadow-path-guidance` audit pins that wording, its mutation test removes
the option to prove the audit rejects the regression, and the shadow-path
test derives its ignored variant from the instruction before checking a
standard-ignored shadow.

## Instruction delivery

### Skill-based on-demand delivery of phase instructions: no-go (2026-07-16)

Issue #1416 investigated packaging IDD phase instructions
(`.github/instructions/idd-*.instructions.md`) as Claude-compatible
skill bundles (`SKILL.md` under `.claude/skills/` / `.opencode/skills/`),
on demand, motivated by issue #1413's OpenCode support track: OpenCode's
only conditional-loading mechanism is skills, unlike Copilot's `applyTo`
frontmatter. The full findings live in
`docs/skills-delivery-investigation.md`, which reaffirms and extends
`docs/claude-skill-strategy.md`'s prior Claude-Code-only no-go (which
evaluated wrapping the whole execution loop as a skill) to explicitly
cover OpenCode.

The decision: **no-go**, for either agent, under the current phase-file
boundaries. Once issue #1414 generalizes `AGENTS.md` into the shared
OpenCode/Codex CLI entry stub, OpenCode gains the same
routing-table-plus-on-demand-Read mechanism Claude Code already has, so
a skill wrapper would change only _how_ a phase file is requested, not
_whether_ it already loads on demand. More importantly, neither runtime
documents a "must load unconditionally" primitive for skills — every
invocation path is either an explicit model/user action or a subagent
preload, never a forced load at session start — so converting a
load-bearing phase file (e.g. `idd-claim.instructions.md`,
`idd-pre-merge.instructions.md`) into a skill would replace a
deterministic routing-table read with a probabilistic model judgment
call, weakening exactly the fail-closed guarantee the
overview-core claim-revalidation gate relies on those phase files being
read for. A third synchronized surface alongside `idd-template/` and the
generated `.github/instructions/` files would also multiply the drift
matrix for every phase-file edit.

Conditions that would revisit this: recorded evidence of routing-table
navigation failures on either agent at a material rate; either runtime
documenting a mandatory/required skill-invocation primitive; or explicit
adopter demand for skill-form delivery with a concrete use case the
routing table does not already serve. A future audit that re-discovers
this question (see issues #1413, #1414, and #1416) should treat it as a
decided trade-off rather than re-running the investigation.

### Microsoft APM as an additional distribution channel: no-go (2026-08-02)

Issue #1727 investigated whether this repository should distribute the
IDD template through [Microsoft APM](https://github.com/microsoft/apm)
(Agent Package Manager), a pre-1.0 MIT-licensed package manager for
agent context, beside the existing `idd-template/ONBOARDING.md`
raw-fetch-and-copy flow. The full findings live in
`docs/apm-distribution-strategy.md`.

The decision: **no-go** for the core template. Five payload classes
(`.github/workflows/idd-advisory-convergence.yml`, `.githooks/`,
`.github/idd/config.json`, `profiles/`, `idd-template/docs/**`) have no
APM primitive at all — APM's `hooks` primitive is a false-friend name
collision with `.githooks/`, since it covers harness-runtime
lifecycle callbacks, not git hooks. The phase-instruction corpus's real
activation key is workflow-step position, which does not map onto
APM's file-glob-scoped `applyTo` frontmatter; encoding it either way
degrades current behavior (a meaningless glob, or folding every phase
file into the always-loaded compiled context and blowing the
`instructionSizeBudgets`/`bundleBudgets` caps). APM's `apm.lock.yaml`
pins per-file content hashes, which is structurally incompatible with
the template's 26 `{{...}}` placeholder occurrences that onboarding
substitutes in place — every onboarded repository would carry
permanent, unresolvable drift from completion onward. Multi-target
compilation also breaks the corpus's own cross-references (bare-prose
mentions of `<name>.instructions.md`, the large majority of the
corpus's ~200 such references) on every non-Copilot target, since each
target compiles instructions to a different directory and, for several
targets, a different file extension. Net, adopting APM for the phase
corpus reproduces the "third synchronized surface" objection that
already decided the skill-delivery no-go above, now as a new external
CLI dependency rather than a same-repo generated file tree.

The one favorable exception: `skills/issue-authoring/` already
conforms to APM's skill-frontmatter contract, already uses the
`references/` convention, carries no placeholders, and its drift
arithmetic is net-neutral — APM's skill-bundle deployment would
plausibly **replace**, not add to, the existing
`skills/issue-authoring` → `.claude/skills/issue-authoring`
`mode: "exact"` sync pair. That exception is recorded as a named
revisit condition, not an adoption; APM's pre-1.0 release cadence (10
tagged releases in roughly 6.5 weeks as of this analysis) is an
independent, ongoing maintenance-risk factor even for that narrow case.

Conditions that would revisit this: APM reaching a stable schema; APM's
`instructions` primitive gaining a workflow-step-scoped activation mode;
explicit adopter demand with a concrete use case the raw-URL path does
not already serve; or a bounded pilot of `skills/issue-authoring/`
alone. A future audit that re-discovers this question (see #1727)
should treat it as a decided trade-off rather than re-running the
investigation.

### User-global install: the receipt cannot prove who wrote a file (2026-10-14)

Observed 2026-10-14 on pull request #4271 (issue #4244, the
user-global installer's entry-file edits): a Copilot review thread
([discussion r4272506041](https://github.com/kurone-kito/idd-skill/pull/4271#discussion_r4272506041))
showed that a hand-edited `receipt.json` could list a user's own
`CLAUDE.md` as a `file` record with that file's SHA-256, and uninstall
then deleted the whole file after checking only that hash. Commit
`b7f957284` fixed the defect: uninstall now removes a whole-file entry
record only when the content is what install writes for that harness.
For `CLAUDE.md` and `opencode.json` that content depends only on the
entry path, so the check is exact. For `AGENTS.md` the entry text inside
the block can change between versions, so that commit checked only that
one managed block spans every byte, and the text between the markers was
not compared. Issue #4319 closed that gap on 2026-10-15; see the
`AGENTS.md` bullet below. A forged record that names an ordinary user
file is refused, and the file survives.

The fix cannot prove authorship, because the receipt is a plain file in
the user's data root with no signature, and a path plus a hash cannot
tell an installer-written file from a user-written one with the same
bytes. The issue #4244
[hold comment](https://github.com/kurone-kito/idd-skill/issues/4244#issuecomment-6171923692)
posed three options: (a) accept the residual risk and document it, (b)
add a provenance mechanism to the receipt, and (c) refuse identical
content by another rule, for example a fresh receipt check. The
maintainer chose (a). The body of issue #4305 is the written record of
that choice; no comment on issue #4244 or pull request #4271 states it.

The reason for (a) is that the fix already limits the risk to what
uninstall compares, by record kind, while (b) would be a receipt design
change (the receipt format is version 1):

- A `file` record for `CLAUDE.md` or `opencode.json`: uninstall removes
  it only when its bytes equal install's own output. The residual risk
  is a user-authored file that equals that output byte for byte.
- A `file` record for `AGENTS.md`: since issue #4319, uninstall removes
  it only when its bytes equal the managed span rendered from an entry
  text that the receipt records for a version directory. The receipt
  lists one such text per installed version, because an install that
  selected no harness leaves `AGENTS.md` with an older version's text, so
  uninstall compares with each of them. Each text must hash to its own
  record, and when none is left uninstall refuses. The residual risk is a
  user-authored file that equals one of those spans byte for byte. Before
  issue #4319 the check was only that the file is one managed block, from
  the installer's begin marker line through its end marker line, with any
  text between the markers.
- A `managed-block` record: uninstall removes the span between the
  installer's own begin and end marker lines when the span's SHA-256
  equals the record, and it leaves every byte outside the span. The
  residual risk is a span a user wrote between those marker lines, with a
  hand-written record of its hash. The span is not compared with
  install's output.
- A `json-instruction` record: the receipt parser accepts only the data
  root's own entry text as the value, so uninstall can remove only that
  one string from `instructions`, and the then-empty `instructions` key
  when the record says install created it. The residual risk is a
  user-authored `instructions` string with that same value, which appears
  exactly once. The value restriction narrows what a forged record can
  name; it does not prove who added the string. This risk is accepted
  with no code change (issue #4319).
- A payload or skill-copy `file` record, which issue #4243 added: uninstall
  checks the path shape and the SHA-256, and nothing else. The shape is a
  file under a version directory of the data root, or under the
  `issue-authoring` or `idd-spec-audit` skill directory of a skill root.
  The residual risk is a file a user placed in one of the installer's own
  directories, with a hand-written record of its hash: uninstall removes
  it. The path shape keeps a forged record from naming a file anywhere
  else. This risk is accepted with no code change (issue #4319).

A reinstall runs the same comparison. Until issue #4327, a reinstall
rewrote a `file` record for any of the three entry files after checking
only the file's SHA-256, so a hand-written record that named a user's
own `CLAUDE.md` with that file's hash made `--install-user-global`
replace the file. The worker for issue #4319 found this on 2026-10-15,
and the body of issue #4327 records it. The forged-record tests written
for issue #4327 failed for all three entry files on `main` at commit
`198a62451`. Install now rewrites a whole-file record only when the
file's bytes equal what install writes for that harness, with the
`AGENTS.md` comparison taking the same recorded entry texts as
uninstall, so an upgrade, and an install after one that selected no
harness, still rewrite an older version's text. A file whose bytes
already equal the new content is left alone. Any other bytes make the
plan refuse before any write, name the path, and exit 1. When no
recorded entry text is left to compare, an `AGENTS.md` rewrite is
refused too. Removing only the record does not clear it, because the
block then reads as an unrecorded block that differs from the entry text
and install refuses again; the operator removes the record and the stale
block, then reruns. The residual risk is the one named for uninstall: a
user-authored file that equals install's output byte for byte.

Observed 2026-10-15 on issue #4319, against `main` at commit
`94d0bb2f2`: a throwaway script installed into a sandbox home, edited
`receipt.json` by hand, and ran uninstall. An `AGENTS.md` that held the
begin line, a line of the script's own text, and the end line was
removed, which is the case the `AGENTS.md` bullet above now refuses. An
`opencode.json` whose `instructions` held the script's own copy of the
entry path lost that string, and the key too, because the record said
install created the key. A file the script put in the `issue-authoring`
skill directory was removed on a forged record. Only the `AGENTS.md` case
changed afterwards; the other two are the accepted risk above.

The maintainer's decision (issue #4305) covered the entry-file records
that issue #4244 added. Issue #4319 scopes the follow-up: it tightens
the `AGENTS.md` check and records the accepted risk for the payload and
skill-copy records, with no code change for those, and the body of that
issue is the written record of the scope. No wrongful removal has been
seen in use. The install and uninstall code was dormant when the scope
was written, and issue #4245 has since exposed it on the onboarding CLI
as `--install-user-global` and `--uninstall` (merged 2026-10-15), so
this entry now describes a live path.

Read this entry before changing the entry-file edits or the receipt. A
new provenance mechanism, for example a signed receipt, needs its own
maintainer decision, recorded here; this entry does not authorize one.
Conditions that would revisit this: an observed uninstall that removed
user-authored content, or a decision to add a provenance mechanism.

## Helper runtime launchers

<!-- cspell:words bunx -->

The `ephemeral-npx` profile resolved every helper through
`npx --yes --package <spec> idd-*`. On 2026-10-08, on WSL2 (Linux
6.18.40.1-microsoft-standard-WSL2) with Node 22.23.2, npm 10.9.8, pnpm
12.9.1 and bun 1.4.2 installed from the bun npm package, `idd-helper-bundle-manifest
--help` ran against the default mutable spec
`https://codeload.github.com/kurone-kito/idd-skill/tar.gz/refs/heads/main`
(about 8.9 MB gzipped), each launcher with its own isolated cache. The hyperfine
means were: `npx --yes --package`, 2.96 s cold, 917 ms warm, and a timeout at
the 60 s cap with the network blocked; `pnpm dlx --package`, 1.46 s cold, 71 ms
warm, and it runs with the network blocked; `bunx --package`, 0.59 s cold, 57 ms
warm, and it runs with the network blocked. On the same machine the
`package-manager` forms cost 52 ms for `node` on the bin directly, 56 ms for
`node_modules/.bin/idd-*`, 68 ms for `pnpm run` and `pnpm exec`, and 132 ms for
`npm run`. The repository pin makes the pnpm shim report 12.4.1 inside its own
checkout, which is why the launcher probe runs in the target root.

pnpm refuses a codeload archive for some references when the manifest has a
`prepare` script. Against git+file toy repositories under pnpm 12.9.1 the
script keys `prepare`, `prepublish`, `prepack` and `publish` trigger the refusal,
and `prepublishOnly`, `postpack`, `preinstall`, `install`, `postinstall`, `test`
and `build` do not. The commit-SHA form
was refused under every pnpm version tried, with ERR_PNPM_GIT_DEP_PREPARE_NOT_ALLOWED
under pnpm 12, and the `refs/heads/main` form was refused under pnpm 10. The fix
is kurone-kito/idd-skill#3829,
which removed the script. The pre-fix matrix, by ref shape and pnpm version, is:

| Ref shape in the URL | pnpm 12.9.1 | pnpm 11   | pnpm 10   |
| -------------------- | ----------- | --------- | --------- |
| `refs/heads/main`    | runs        | runs      | refused   |
| `refs/tags/v0.14.0`  | runs        | not tried | not tried |
| a commit SHA         | refused     | refused   | refused   |

The codeload acceptance runs on its merge commit
`bb9d7d7bca5cea2df863333102882491916a900a` passed `pnpm dlx` under pnpm 10, 11
and 12, and `pnpm add -D` under pnpm 12.

A cached launcher serves a stale copy of a mutable URL. A second run still ran
the first version of a tarball after the server began serving a different one on
the same URL, under npx, pnpm dlx and bunx alike, so a faster launcher does not
change freshness. pnpm's `dlxCacheMaxAge` defaults to 1440 minutes. The default
spec is mutable, which is the argument for pinning, not against the launcher.

`auto` floors at `PNPM_DLX_MIN_MAJOR`, which the merged source sets to 10.
pnpm 9 reads `--package` as a package name and answers 404, so it is excluded,
and pnpm
10 is the lowest major the acceptance runs covered.

Bun was measured and not adopted. Its warm advantage over pnpm dlx is 14 ms,
about the spread of the package-manager forms above. Its cold advantage is about
0.9 s once per cache lifetime. bunx creates one temporary install directory per
bin, so each further helper costs about 0.5 s even with the global cache warm,
where pnpm dlx shares one install across bins at 60 to 110 ms. bunx honours the
Node shebang and runs under Node in a probe package, because only `bunx --bun`
switches the runtime, so it is a launcher change with no runtime benefit here.
bun 1.4.2 also has open Windows defects: oven-sh/bun#44033 (opened 2026-09-26; the
fix pull request oven-sh/bun#44058 was not merged at the time of writing),
oven-sh/bun#39357 (opened 2026-08-16) and oven-sh/bun#36826 (opened 2026-08-03).
Bun ran the commit-SHA URL that pnpm dlx refused, so omitting it is sound only
once the first track has landed.

## Documentation conventions

### Cite the observed incident

Issue #1596 adopted this convention after observing that
`mew-ton/soloscrum` cites a concrete incident for each entry in its
anti-pattern lists (for example, "Observed 2026-05-09 on issues 8 and
9" in that project's own tracker — not this repository's). A citation
raises the authority of a documented prohibition for
both humans and weak models — the rule reads as field evidence, not
authorial preference — and lets a later session check whether the
cited incident still motivates the rule.

When documentation or instruction text names an anti-pattern or
failure mode, cite the concrete incident that motivated it: a date
plus an issue or PR reference, when one exists. When no such incident
exists — the rule is preventive rather than a response to something
that already happened — say so explicitly, using the phrase
"preventive; no observed incident yet", so the absence of a citation
reads as a deliberate statement rather than an omission.

The convention applies **forward**, to new or edited passages only.
Retrofitting an existing passage with a citation is in scope on
budget-exempt `docs/` surfaces, but out of scope for
`.github/instructions/` files: do not edit an instruction file solely
to add a citation. That exemption is not retrofit-only — a brand-new
`.github/instructions/` passage that names an anti-pattern or failure
mode is exempt from the citation requirement too, for the same
reason: those bundle budgets already sit near their ceiling (see the
headroom review in #1525; scope clarified by #1647 after CodeRabbit
read the original wording as covering only retrofits).

When an instruction passage's motivating incident is worth recording
in full, put the date-plus-reference in a paired
`docs/idd-design-rationale.md` entry and link to it by section anchor,
as most cited passages already do. A bare issue-number aside directly
in the instruction text remains acceptable in place of that link when
no paired entry exists — both forms fit inside the tight
instruction-bundle budget that motivates the exemption; neither is
required.

**Re-anchoring ready carrier drafts (issue `#5061`).** Observed 2026-11-05
during the publication check on carrier issue `#5054`. Its only draft was a
resolver child split from issue `#4707` and anchored to issue `#4694`. The
replay found that issue `#4694` had no `status:authoring` label and its current
owner generation pointed to closed issue `#4867`, so the standard child
publisher correctly refused the old anchor. The reviewed child was later
re-authored as issue `#5062` under held roadmap `#5060`.

The carrier procedure had said to leave the carrier open when a publication
route refused a draft, but did not describe how a later session could safely
continue when the original anchor was no longer held. That left no explicit
route for checking mapped targets and current claims or pull requests,
publishing a fresh held roadmap set, updating its Tracks list after child
identities existed, or reconciling an uncertain create without duplication.
The re-anchoring procedure keeps the old owner history immutable and
fail-closed, records each new child mapping, and leaves the carrier open until
all drafts are resolved.

### Trace a documented output field to its print/return call site, not a type or variable name

While drafting #2474's documentation of field-name variance across
this repository's evidence-collector helper scripts, an initial pass
made several confident, specific claims about which top-level JSON
keys a given helper actually returns. A fact-checking pass found that
roughly half of those claims were wrong — not because the underlying
behavior was misunderstood, but because a TypeScript **type name** or
an internal **local variable name** had been mistaken for an actual
printed/returned field. For example, `advisory-convergence.mts`'s
printed object was described as returning a `verdict` field: `verdict`
is only the local variable name holding the whole printed document
(the `AdvisoryConvergenceVerdict` type), never a key nested inside it.
`discover-viability-gate.mts` was described as returning a `passed`
field: `passed` exists only on an internal per-issue helper result and
is never copied into the printed top-level object. A second,
independent verification pass, re-tracing every claim to the file's
actual `JSON.stringify(...)` / `process.stdout.write(...)` call site
rather than to the nearest plausible-looking name, caught and
corrected every instance before the documentation merged (observed
2026-09-03, #2474).

When documenting what a script or function actually returns or
prints, trace every claimed field name to its literal
`JSON.stringify(...)` / `process.stdout.write(...)` / `return` call
site in the current source — never infer it from a type name, an
interface field, or a local variable name that merely looks like it
could be the same thing.

### Require a profile-selected pointer before helper commands

Observed 2026-09-12 and 2026-10-05 on kurone-kito/setup.ubuntu: pull
request #162 patched two instruction files (the appendix and
suitability) and three docs to add profile-selected forms, but the
v0.14.0 re-import (#201) erased those patches (at the base commit the
appendix had 3 and suitability 2 occurrences of `profile-selected`, at
the import commit 0). Seven review threads then reported bare commands:
the appendix provider-outage block (two threads, one per bot), the
suitability close-execute block, three lite files (merge-handoff, resume,
resume-stall), and one thread on the F4 and stall-recovery commands
(`idd-merge`, `idd-resume-stall`). An adopter on `ephemeral-npx` had to
fix this by hand twice (#154 tracked and fixed as #162, and #201).

The `unpointed-source-form` audit rule requires any non-exempt bare
`node scripts/<name>.mjs` invocation in instruction files to be
preceded (in the same file, or within the same blank-line-delimited
paragraph or fenced block) by the `profile-selected` token (matched
case-insensitively). In addition, a dedicated regression test
verifies that each of the ten instruction files pairs its
`profile-selected` pointer with a reference to
`docs/idd-helper-scripts.md` in the same paragraph or list item.

The check is scoped per file rather than per command because instruction
files establish the helper resolution contract once near the top or
before the first helper command; requiring the pointer on every command
or block would add repetitive boilerplate across dozens of blocks
without increasing clarity.

Two deliberate non-goals:

1. A strict per-paragraph rule (every block with a bare use must
   contain `profile-selected`, counting fenced blocks as separate
   blocks): this would catch more but failed 36 blocks in 18 template
   files, creating excessive verbosity.
2. Requiring `docs/idd-helper-scripts.md` on the exact same line as
   `profile-selected`: this would fail 14 more template files where the
   path is named within the same paragraph or surrounding list item.

## Auto-decide at a stop

The procedure is written once, and its order is fixed by the operator's hearing
of 2026-11-01, recorded in roadmap kurone-kito/idd-skill#4955. The hearing set
seven steps that a session takes at a stop in a switched-on class: check the
switches, rule out a false positive on mechanical evidence, check the caps,
weigh the options, apply the needs-decision stop test, record a confirmation,
and then act. Each class child applies these steps at its own stop, so the steps
are not restated there.

Two incidents set the false-positive rule. On 2026-10-15 (UTC), a claim of issue
`kurone-kito/idd-skill#4368` skipped the authoring-owner guard on the session's
own reading. Later the same day, the worker on issue
`kurone-kito/idd-skill#4375` read the B3 scope gate as a post-push gate,
withdrew its own hold, and pushed. The rule therefore says that a judgment that
a rule is too strict is never a false positive, and that a session may use only
a class's documented remedy, never an ad hoc flag.

The record comes before the action, so that a person can see and undo a choice
from its confirmation issue. A decision that cannot be recorded leaves today's
stop in place, and the caps count records, not links, so a failed link does not
change them.

**Provisional decisions.** Roadmap kurone-kito/idd-skill#4528 adds an opt-in
lifecycle for decision issues that reuses this section's switches, and this note
records why that lifecycle is shaped as it is. The rules themselves live in
[Provisional decision lifecycle](idd-workflow.md#provisional-decision-lifecycle);
the adopter's view is in
[Provisional Decision Opt-in](customization.md#provisional-decision-opt-in).

**The trade.** A needs-decision issue costs waiting time, and so does everything
that depends on it. The opt-in buys that time back by letting a session act on
a recorded, compared choice, and pays for it in possible rework. Two design
choices keep the payment bounded. The source stays open, with its needs-decision
label, until a person answers, so an agent's choice never becomes a human's by
default. Later work may use the merged result only on exact proof (the recorded
head and merge commit of the merged pull request), so a rework can name the
work it affects without reverting it. Both are preventive; no observed incident
yet.

**Why confirmation is a procedural gate.** The first plan for the replay
evaluator of issue kurone-kito/idd-skill#4571 held on 2026-10-20: it asked what
"independently verifies a human's explicit acceptance" and what durable,
independently authenticated evidence a later session could retrieve
([the hold](https://github.com/kurone-kito/idd-skill/issues/4571#issuecomment-6283149765)).
Independent authentication of a person's answer could only have come from
separate accounts, human-only signing keys, or signed transcripts, none of which
a repository that shares one authorized account can supply, and the existing
claim markers need none of them. That was an overconstraint. The operator's
clarification on 2026-10-23 on roadmap kurone-kito/idd-skill#4528 made
confirmation a procedural gate instead: an actual explicit reply, recorded as a
durable and scoped record by an authorized recorder, with no separate identity
proof. The recorder trust assumption is stated once, in the
[lifecycle section](idd-workflow.md#provisional-decision-lifecycle); the
documents that adopters read link to it.

**Why the gates do not move.** The flag supplies a decision, never a permission.
A choice about how to implement a fix is distinct from permission to leave a
mandatory gate unsatisfied, so claim ownership, CI, required reviews,
unresolved threads, effort limits, and the merge policy keep their own
contracts, and a bound source is only left out of the closing set, never out of
a blocker (preventive; no observed incident yet).
