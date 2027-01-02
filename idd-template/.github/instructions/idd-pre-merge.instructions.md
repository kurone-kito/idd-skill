# IDD — Pre-Merge Conditions Phase (F1–F2)

Read after the E-phase branch-sync check confirms no sync is required,
or when returning to merge-gate checks after a sync cycle. Covers F1 and F2.

This phase's review gate for the selected review policy (`review-quiet-window`
by default) depends on GitHub review state, not the local CLI, so follow it
under any local agent.

F2's merge-gate timing defaults are named in
[IDD policy constants](../../docs/policy-constants.md) — canonical,
not an override.

Before any F-phase mutating action, apply the
[shared claim revalidation gate](idd-overview-core.instructions.md#claim-revalidation-gate).

After a forced handoff on an open PR, the successor must rebuild
review state through E1/E2 under its own `{claim-id}` before
merge-bound routing continues — a live status digest or prior-claim
marker is UI/audit context only, and cannot satisfy review currency,
claim ownership, advisory wait, or CI gates.

When all F2 conditions are satisfied, proceed to
`idd-merge-handoff.instructions.md`.

## F1 — Final branch-state check

Read the current branch state. When helper runtime is enabled, call:
`idd-branch-conflict-state --pr {pr-number}`

Otherwise read the state directly:

```sh
gh pr view {pr-number} --json mergeable,mergeStateStatus,headRefOid,baseRefName
git fetch --no-tags origin {development-branch}
git merge-base {pr-head-sha} FETCH_HEAD
# vs: git rev-parse FETCH_HEAD; mismatch/unresolvable = baseAdvancedSinceMergeBase: true below (best-effort)
```

This check is read-only — F1 does not rebase, merge, or push.

Route on `callSiteRouting.f1` from the helper output. With helper runtime
disabled, route the state from the `gh pr view` output with the table in
the [helper contract](../../docs/idd-helper-scripts.md#branch-conflict-and-synchronization-state-evidence).

- **`proceed-to-f2`**: proceed to F2. This route means conflict-freeness
  only. An UNSTABLE `clean` branch takes this route only when the helper
  lists at least one non-passing head run or check suite and every such entry
  is non-required and `action_required` or `pending` (issues `#4209`,
  `#4309`); otherwise it holds, and with helper runtime disabled an UNSTABLE
  branch always holds. If `baseAdvancedSinceMergeBase: true`,
  run the profile-selected trial-merge audit command for `--pr {pr-number}`
  (see the trial-merge audit entry in `docs/idd-helper-scripts.md`) for
  push-free evidence (advisory; this routing does not change). A `not-run`
  verdict with reason `tooling-changed` is the expected result for a pull
  request that changes tooling, and it does not change this routing; that
  pull request relies on its own required CI. With helper runtime disabled,
  skip the audit.
- **`return-to-e-phase-branch-sync`**: return to the E-phase branch-sync
  check in `idd-review-triage.instructions.md`, first setting
  `Phase: F1 sync-required`, the branch state in `Open blockers`, and
  `Next action: E-phase branch-sync` on the digest.
- **`retry`**: transient, not terminal. Do **not** hold; re-poll after a
  short wait, up to the attempt budget in the helper contract, then route
  by the first settled result. Only a result still `retry` after the
  budget falls through to `hold`.
- **`hold`**: post a PR comment documenting the branch state and stop. A
  maintainer must clear the hold.

## F2 — Pre-merge condition check

Verify **all** conditions below; each states its required evidence and
failure route. The F2 snapshot at the end records the final
activity-universe values the handoff phase consumes.

Do not treat "one bot says clean" as sufficient evidence: checks must cover
the full activity universe (human reviewers and advisory bots such as
Copilot, CodeRabbit, and Codex), meaning each item actually posted is read
and dispositioned. Never wait for a non-primary bot's missing review, except the
first-push hold at E12 when `advisoryWait.firstFixPushSecondaryWait` is set; that
hold runs before the push, not here.

The advisory-wait window is Copilot-only
(`idd-advisory-wait.instructions.md`) and does not cover non-Copilot
`advisoryBotLogins`; configured `secondaryQuietWindow` is the quiet-window
blocker below (until `elapsed: true`). F2/F3 MUST NOT merge on bare
CI-green: **Review currency** must confirm a fresh `review-watermark` covers
latest activity, so a late non-Copilot finding returns to E1.

**Nonce passthrough**: when invoking the readiness collector below, pass
`--nonce {nonce}` (this session's activation nonce from claim time) with
`--claim-id`, extending Claim-verification-step-4's nonce collision check to
this merge-time write-gate (Resume-phase cold recovery stays a distinct,
not-yet-wired case; see
[rationale](../../docs/idd-design-rationale.md#activation-nonce-why-a-separate-marker-and-what-stays-deferred),
kurone-kito/idd-skill#1529). Omitting `--nonce` silently skips the
merge-time comparison, so pass it whenever one was recorded.

**Claim identity with empty references**: an active claimed PR targeting a
non-default branch can have empty `closingIssuesReferences` (#4697). Always
pass an active claim's `--claim-issue`, `--claim-id`, and recorded `--nonce`,
regardless of that field. Use `--claimless` (#2017) only for a verified
no-claim PR (no-issue or qualified bootstrap); it skips claim revalidation.

**Polling loop failure mode**: a zero exit with the full readiness
JSON (`ready: false` + `blockers`) is not-ready-yet — keep polling. A
non-zero exit with `{ "error": ... }` is a **call failure**: a usage
error carries a `hint` — fix before retrying; a live `gh` lookup failure
lacks one — use judgment. Conflating either `{error}` shape with
not-ready-yet (kurone-kito/idd-skill#2707) turns a real failure into a silent
stall. A `deferred-followup-unreconciled` blocker never clears by polling:
follow its `detail`.

**Review baseline** (observed 2027-01-01 on pull request kurone-kito/idd-skill#6100):
a `review-baseline` blocker means no trusted, unedited baseline with this
claim id names this head as its whole body (the token and its one note)
(usually E2 did not run). Run E2 on the head, post
its baseline, then rerun; a watermark alone does not clear it. On a manual
path, find that comment yourself under the same rule.

**Watermark before hold** (observed on pull request kurone-kito/idd-skill#4077,
issue kurone-kito/idd-skill#4071): a readiness result computed before any
review watermark exists can block on resolved threads that a watermark would
clear. The order is fixed: record a fresh review watermark for the current
head (E1 Steps 1 and 2), re-run readiness, and post a hold only if the
blocker still stands. A `disposition-evidence` or `review-currency` blocker
with a `hint` names this step; the hint never changes the verdict.

- **Review currency** (live re-fetch required, freshness gate): read the
  most recent `<!-- review-watermark: {agent-id} {claim-id} … -->`
  comment whose embedded `{claim-id}` matches the current active claim
  and whose GitHub author is a trusted marker actor (the first two
  fields, agent-id and claim-id, already located this comment). Extract:
  (c) `{head-SHA}`; (d) `{max-activity-updatedAt}` (`none` if empty);
  (e) `{total-item-count}`; (f) `{latest-ci-completed-at}` (`none` if
  empty). If no trusted same-claim watermark exists, return to E1
  unconditionally. Legacy watermarks without `{claim-id}` must not be
  reused across a restart or takeover, and same-claim watermarks from
  untrusted authors must be ignored and reported as suspicious context
  when they affect routing. Forced-handoff successors treat prior-claim
  watermarks the same way even when branch and HEAD are unchanged. Do
  not delete, hide, minimize, or unmark open-PR operational markers
  during this recovery; with no trusted same-claim watermark for the
  successor claim, return to E1 and rebuild review state there.
  When helper runtime is enabled, prefer the read-only [merge-gate helper evidence](../../docs/idd-helper-scripts.md#stable-helper-evidence-outputs).
  Retry the identical invocation once only for a transport failure with
  no well-formed result (connection failure, timeout, DNS, or retryable
  `5xx`/`429` without substantive JSON) or well-formed JSON containing
  only a collection-failure placeholder, not a gate criterion. Do not
  retry non-retryable `4xx` (`401`/`403`/`404`); discard the output and
  use the direct-fetch path without retry. Do not retry a substantive
  gate result (for example `claim.matchesExpectedClaim: false`); trust
  it unchanged. If the same failure recurs, fall back to the discard-and-fetch-directly
  path. For invalid JSON, missing sections, or disagreement with live
  GitHub, use that path without retry. It fetches the E1-scope activity
  snapshot plus current HEAD CI directly. This follows
  `ciWait.rerunPolicy` in `idd-ci.instructions.md`; instructions remain
  canonical. On manual paths (helper unavailable or output discarded),
  fetch the PR's current `baseRefName` from GitHub during F2 (for example,
  `gh pr view {pr-number} --json baseRefName --jq .baseRefName`); do not
  reuse F1's `prBaseSha` or an earlier base read. If the fetch fails or
  yields no single non-empty name, hold F2 and do not report review
  currency as current. Compare optional field (g) `{base-ref}` with that
  value; if they differ, return to E1. A legacy six-field marker has no
  base, so skip only this comparison and continue every check below. The gap
  was observed on 2026-11-05 on pull request `#5050` (issue `#4880`).
  Return to E1 if **any** of the following is true:
  - The current PR HEAD SHA differs from the stored `{head-SHA}` (a new
    push after E1's snapshot, even if the watermark posted later).
  - The stored value is `none` and the live snapshot is non-empty
    (empty at E1 time, now has review activity).
  - The stored value is not `none`, and any fetched item's `updatedAt`
    is strictly newer than `{max-activity-updatedAt}` (new activity
    since the last E1 run).
  - The stored value is not `none`, and the live total item count
    exceeds `{total-item-count}` (new items at the same max timestamp,
    missed by the previous check).
  - The current latest passing CI timestamp for HEAD, selected as in E1
    (CheckRun `completedAt`; StatusContext
    `updatedAt`; passing: CheckRun `SUCCESS`, `SKIPPED`, or `NEUTRAL`;
    StatusContext `SUCCESS`; later failures ignored), differs from
    `{latest-ci-completed-at}` in the watermark (the selected timestamp
    changed after E1's snapshot; if `none`, any current passing CI triggers
    re-evaluation) — commonly a late label-triggered job;
    sequence it before E1.

  Structural ack-only carve-out: when the only trigger above is newer
  activity/count growth that helper evidence proves is solely
  post-disposition advisory-bot acknowledgement
  (`reviewCurrency.live.ackOnly.items` all ack-only, sibling
  `reviewCurrency.live.effective` current,
  `reviewCurrency.comparisonReason: ack-only-post-disposition`), the advisory
  courtesy-ack convergence rule in `idd-review-triage.instructions.md`
  applies — do not return to E1 for that activity alone (still confirm
  the semantic residual; every other trigger/gate is unaffected).

  A current-claim agent's own post-watermark disposition replies are expected
  convergence activity, not reviewer input, and the E-phase branch-sync
  `clean` / `behind-no-conflict` route's watermark refresh already re-covers
  them. Any other own-agent-authored procedural or status comment after the
  watermark (for example, a hold comment explaining a blocker) that introduces
  no reviewer or bot finding of its own is also expected convergence activity,
  but that route's refresh does not re-cover it. If a return-to-E1 is
  triggered solely by disposition replies, other such comments, or both,
  refresh the watermark directly instead; every other F2 trigger and gate is
  unaffected.

  Third-party advisory bot skip-review carve-out: the same applies to
  a third-party advisory bot's own skip-review or no-action notice
  posted after the watermark — when helper evidence shows it carries
  no reviewer finding or actionable content, a return-to-E1 triggered
  solely by that notice refreshes the watermark directly instead; a
  mixed-cause trigger still returns to E1 normally.

  Missing-watermark sequence (PR `#4331`, issue `#4366`): when
  `review-currency` returns `missing-watermark` and every blocking
  disposition-evidence item is an ack-only reply to a disposition, clear
  the missing watermark first. Check the full E1 Step 1 snapshot before
  refreshing: if any `embeddedFindings` entry has `uncoveredCount` above
  zero, return to E1 instead, because `embeddedFindings` is excluded from
  `dispositionEvidence` and the refresh would mark that finding handled.
  Otherwise refresh it directly, as the carve-outs above do, then re-run
  `pre-merge-readiness` on the refreshed snapshot. Apply the
  ack-only override only if that re-run reports
  `dispositionEvidence.soleCauseAckOnlyPostDisposition` as `true`. A refresh
  adds no disposition, so a `missingRegularComments` entry still blocks: a
  plain comment is not ack-only and needs its own disposition.
- **`review-quiet-window` gate** (`reviewPolicy: quiet-window` only): it
  replaces the advisory bot wait, the secondary quiet window, terminal
  Copilot unavailability, and stale-request recovery below. Follow
  [Quiet-Window Profile](../../docs/idd-review-policy-profiles.md#quiet-window-profile)
  (`helperRuntime` absent: its helper-free procedure), including its skip
  offer.
- **Advisory bot wait** (restart-safe enforcement): schedule a wake, or
  background only if the topology-safety condition holds (confirmed to
  route completion back to this turn) — otherwise wait synchronously:
  no single `gh` command blocks on Copilot review state (unlike a CI
  run), so run the AW poll loop below as a foreground wait, never via
  `run_in_background` absent the confirmed condition — see
  [idd-ci.instructions.md's Wake-up
discipline](idd-ci.instructions.md#wake-up-discipline).
  `PR_HEAD_SHA` is already available from the review-currency check
  above. Apply the advisory-wait protocol
  (`idd-advisory-wait.instructions.md`):
  1. Run **AW1**. If **SATISFIED** → this check is **satisfied**;
     continue to the **CI** check. (This short circuit is the
     proven-coverage case — `LAST_COPILOT_COMMIT == PR_HEAD_SHA` — or a
     head settled by the low-risk tier (the definition under
     **Primary advisory bot** in `idd-review-fix.instructions.md`); since
     AW1 alone has no marker data to evaluate the settled-window
     sub-case below, it never consults **AW3-S**.)
  2. Run **AW2** to fetch markers.
  3. Apply the **AW3** decision table:
     - **SATISFIED**, `COPILOT_PENDING` `"false"`, `COPILOT_PENDING_COVERS_HEAD`
       `"false"` (settled by elapsed time alone, never proven the
       request reached Copilot — `#2327`): consult **AW3-S**'s
       `staleRequestRecovery.action` first, the same way E14 step 4
       does. `"attempt"` runs its bounded cycle (non-pending entry:
       skip **Remove**, start at **Request**; a proven
       failure-to-register completes the cycle per the entry's
       inverted step 4/5 disposition), **then** continue to the CI
       check (this accumulates recovery-cycle evidence toward
       `COPILOT_UNAVAILABLE`; the check's own satisfied status is
       unaffected). `"cap-exhausted"` handles like **CAP_EXHAUSTED**
       below instead — post the hold and **stop**; do not continue to
       the CI check for this action (the mandatory stop from
       **CAP_EXHAUSTED** below still applies; this recovery-cap
       exhaustion does not waive it). `"not-applicable"` falls through
       unchanged and continues to the CI check.
     - **SATISFIED** (otherwise) → this check is **satisfied**;
       continue to the CI check.
     - **DISPOSITION_NEEDED** → do not merge; return to E14.
     - **HOLD** → post the hold comment from **AW4** and stop.
     - **RECOVERY_NEEDED** → post the recovery marker from **AW3-R**
       without requesting another Copilot review, then enter the normal
       WAIT polling path using refreshed AW2/AW3 state. Then **go back
       to the first condition in F2**.
     - **CAP_EXHAUSTED** → post the cap-exhausted hold comment from
       **AW4** and stop.
     - **REQUEST_NEEDED** → return to E14 to request Copilot review and
       post a fresh marker. Do not post a new request in F2.
     - **WAIT** (`COPILOT_PENDING` is `"true"`, elapsed <
       `PENDING_WINDOW_MINUTES` min) → wait the remainder of the window
       (poll every `POLL_INTERVAL_MINUTES` min, refreshing
       `EARLIEST_SAME_HEAD_AT` per **AW2** each iteration, applying
       **AW5** if the marker disappears), then **go back to the first
       condition in F2** to re-evaluate all conditions.
     - **WAIT** (`COPILOT_PENDING` is `"false"`, elapsed <
       `SETTLED_WINDOW_MINUTES` min) → wait the remainder of the settled
       window (same polling rules), then **go back to the first
       condition in F2**.
     - **WAIT** (`COPILOT_PENDING_GRAPHQL_ONLY` is `"true"`, elapsed >=
       `SETTLED_WINDOW_MINUTES` min) → poll every `POLL_INTERVAL_MINUTES`
       min (same polling rules), then **go back to the first
       condition in F2**.

  GitHub removes a reviewer from `requested_reviewers` on review
  submission or manual cancellation — either counts as no longer
  pending for merge purposes.

  **Terminal Copilot unavailability**: not gated above — see
  [Terminal routing](idd-advisory-wait.instructions.md#terminal-routing-1570);
  an unwaived `copilot-terminal-unavailable` in `blockers[]` stops here
  with that section's hold regardless.
- **Secondary advisory bot quiet window** (opt-in; unset never blocks):
  when `advisoryWait.secondaryQuietWindow` (#2335) is configured,
  `secondaryQuietWindow.elapsed` must be `true`. A
  `secondary-quiet-window` blocker means that window has not elapsed
  since the last substantive review activity; wait (poll per
  `advisoryWait.pollInterval`), then re-evaluate F2. The only wait for a
  non-primary advisory bot here is this `secondary-quiet-window` blocker, and
  it never waits for any bot to review (the E12 first-push hold runs before
  the push, not at this gate); `advisoryWait.primaryBotLogin`
  (default Copilot) is the only primary. When issue `#2544`'s settled
  buffer clamps the wait, the blocker names that buffer apart from the
  configured window.
- **Scope-overrun evidence** (fail closed): record the full 40-character head
  SHA before readiness. A `claim.scopeOverrun` with `status` `missing` or
  `invalid` (no record, or malformed, stale, or conflicting), or a
  `scope-overrun` blocker, holds F2. An absent
  `claim.scopeOverrun` is a clean scope only on a claim-bound run; a
  `--claimless` run has no claimed issue to record on, so this bullet does not
  apply to it. For an overrun, only a trusted owner's
  `Scope decision: accept head <full SHA>` comment for the current head marks
  the PR ready; a changed head needs a new decision. Without it, apply
  `status:needs-decision`, move the PR to draft, post the post-push
  `scope-overrun` record (`docs/idd-helper-scripts.md`), verify the marker,
  the evidence, the label, and the draft state, then
  release the claim and hand the split to the issue-authoring companion. If
  the companion is unavailable, an audit fails, or a state is unverified, keep
  the claim and report one next action. After an accepted head, return the
  draft to ready with the draft-state helper in `docs/idd-helper-scripts.md`.
- **CI**: Current PR head SHA has all required CI checks generated and
  all passing (→ run CI wait per `idd-ci.instructions.md` using the
  same resolved `ciWait.runningTimeout`, `ciWait.generationTimeout`, and
  `ciWait.rerunPolicy` values; on-success → re-evaluate F2; code-caused
  → `Phase: F2 ci-failure`, E15's code-caused route).

  `pre-merge-readiness` reads `.github/idd/config.json` from the PR's
  trusted **base** ref, not the PR head. When this PR introduces a
  `ciGate.*` key its own F2 evaluation needs, follow
  [ciGate F2 bootstrap](../../docs/customization.md#cigate-f2-bootstrap).
  F2 stays fail-closed here; the human off-ramp in that section is not
  an F2/F3 action.

  **No required checks configured**: When `pre-merge-readiness` reports
  `ci.noRequiredChecksConfigured: true` (unprotected branch, or no
  required status checks), the CI gate is **not** satisfied vacuously.
  Every present run is non-required here, and a run still waiting on
  approval (`action_required`) is ignored as if absent (issue `#4349`).
  Route by `ci.presentRunConclusion` over the actual HEAD runs:
  - `all-passing` → the CI gate may pass (every other present run green,
    or waiver-covered).
  - `pending` → wait per `idd-ci.instructions.md`, then re-evaluate F2. A
    queued, in-progress, or waiting run, a `pending`, `expected`, or
    `requested` status, and a `cancelled` run with no later run of the
    same check all wait here; none is a failure.
  - `some-failing` → **hold**; a non-required `failure`, `timed_out`,
    `startup_failure`, `stale`, or `error` conclusion, or an unrecognized
    state, still holds. Never merge on a vacuous green.
  - `none` (no runs at all, or only `action_required` runs) → **hold**,
    unless `ci.allowedByPolicySetting` is set (the global-only opt-in;
    see [Global-only profile](../../docs/global-only-profile.md)).

  The `action_required` carve-out is this path only: with a required
  check configured, a required `action_required` run is still a failure
  and holds F2 through `ci.status`.

  **External-check waivers**: When `pre-merge-readiness` reports a check
  `coveredByWaiver: true`, a trusted maintainer authorized skipping it
  for the current head SHA and claim. Treat it as passing for F2/F3
  routing **only when**:
  - `waiverEvidence.valid` is non-empty for that check's selector
  - The waiver actor is a trusted marker login
  - The waiver `headSha` matches the current PR HEAD
  - The waiver `claimId` matches the active claim
  - The waiver `expiresAt` is in the future

  Waivers never bypass review currency, advisory wait, unresolved
  threads, unreplied comments, required reviews, disposition evidence,
  or claim ownership. Non-empty `waiverEvidence.wrongHead`, `wrongClaim`,
  `unauthorized`, `expired`, or `malformed` are suspicious context, never
  valid permissions. A waiver posted before its effectiveness
  precondition is met stays valid but inert until then — see
  `idd-pr-submit.instructions.md`'s D4 for the mechanical check.

  **Local validation evidence** (#2323): `pre-merge-readiness`'s
  `localValidationEvidence` field reports whether HEAD-pinned local
  evidence exists for an active `ciGate` outage
  ([`docs/idd-helper-scripts.md`](../../docs/idd-helper-scripts.md#local-validation-evidence-helper))
  — informational only, never a passing check or waiver: an
  unavailable required check stays a CI-gate blocker regardless. With
  required checks unavailable, merges queue until the platform check
  rollup is restored (an out-of-band privileged operation).
- **Required reviews**: required approvals count is satisfied and all
  CODEOWNER approvals are obtained. When helper evidence's
  `reviewerStates.codeownerSelfApproval` `status` is `deadlock` or
  `possible_deadlock`, include it as diagnostic evidence only ([field contract](../../docs/idd-helper-scripts.md#merge-gate-evidence)),
  never permission to bypass this gate. If approvals are absent but no
  open actionable review items exist (`ReviewItems_snapshot` empty), do
  **not** route to E1 — request CODEOWNER/required reviewers directly
  (if not already requested), post a hold comment, and stop. Return to
  E1 only when actual review threads or comments exist (→
  `idd-review-snapshot.instructions.md`).
- **No `CHANGES_REQUESTED`** (human/required/CODEOWNER reviewers only):
  no such reviewer's latest state is `CHANGES_REQUESTED` (→ if not yet
  addressed, return to review triage; if addressed and re-review
  requested, wait up to 30 min, then post a hold comment and stop if no
  response). Advisory bot reviewers (Copilot, CI bots) are exempt —
  their `CHANGES_REQUESTED` does not block merge once the advisory wait
  window completes.
- **Unresolved threads = 0** (backlog gate): no unresolved review
  threads remain, excluding **awaiting-reviewer threads**. Classify
  each unresolved thread:

  | Condition                                                                                                       | Classification              |
  | --------------------------------------------------------------------------------------------------------------- | --------------------------- |
  | IDD/author latest substantive; no later reviewer comment, reopen, or AMD reply ("Awaiting maintainer decision") | `awaiting-reviewer`         |
  | Thread contains an IDD-agent reply starting `**Awaiting maintainer decision**`                                  | `AMD-thread` (not awaiting) |
  | Reviewer commented or reopened (with or without new text) after the latest IDD-agent/PR-author comment          | `not awaiting-reviewer`     |
  | Reviewer has the latest substantive comment (no later IDD-agent/PR-author reply)                                | `not awaiting-reviewer`     |

  `→ return to review triage` if any non-awaiting-reviewer (including
  AMD-thread) unresolved threads remain — E6 will detect any pending
  maintainer response and post a hold.

  Exception: if the repo's branch protection requires conversation
  resolution, the awaiting-reviewer exclusion does not apply and all
  unresolved awaiting-reviewer threads must be resolved here. For each
  remaining unresolved awaiting-reviewer thread under that exception:

  | Latest reply author                        | Action                                                                     |
  | ------------------------------------------ | -------------------------------------------------------------------------- |
  | IDD agent (and no AMD reply on the thread) | resolve directly, then restart F2                                          |
  | PR author (not an IDD agent)               | post a brief acknowledgement reply, then resolve directly, then restart F2 |

  Do **not** route to E1; E1 filters out awaiting-reviewer threads
  and would surface no actionable item.
- **Unreplied comments = 0**: no regular comment from a non-IDD-agent
  lacks a subsequent IDD-agent comment — "subsequent" meaning any
  IDD-agent regular comment posted at a strictly later timestamp (→
  return to review triage). Copilot and CI advisory bot comments are
  handled earlier in the PATH B triage flow (E4-E7) and excluded here.
- **Advisory convergence** (exit-code obligation for Copilot-authored
  review threads, not a judgment call): run `node
  scripts/advisory-convergence.mjs --pr {pr-number} --assert` (or the
  profile-selected `idd-advisory-convergence` command). Non-zero exit
  routes to E1/E4 (check **AW6** first when
  `sameHeadReroll.eligible`; an `ack-suppressed` next-action means
  Clause 1's `suppressedCount` term still needs coverage — see
  `idd-review-triage.instructions.md`'s `review-ack:` paragraph (E6)
  instead of rerolling); `ready: true` satisfies. On
  `instructions-only`, both halves use the [F2 `gh`/`jq` fallback](../../docs/idd-advisory-wait-shell-fallback.md#f2).
  Separately, require `dispositionEvidence.route` to be `proceed`
  (`dispositionEvidence.blockingCount == 0` — both
  `missingRegularComments` (any outstanding non-thread regular PR
  comment from a non-agent author, including the PR author, lacking a
  later IDD-agent reply — a fresh disposition marker for advisory-bot
  comments, or any later IDD-agent body for a human comment) and
  `missingThreads` (any review thread still lacking a clearing reply)
  are empty). Evaluation splits by origin: a **human-authored** thread
  with no IDD-originated reply is presence-only and is not
  `unresolved-without-fresh-disposition` solely for lacking
  `**Accepted**`; later human feedback after an IDD reply needs a fresh
  disposition; a **Copilot / configured-advisory-bot** thread still
  needs a stamped or legacy trusted IDD disposition (or resolution for
  Clause 2). An unmarked human `ok` must not clear those advisory
  threads. That `--assert` check only enforces the _unresolved_
  Copilot-authored subset of `missingThreads`, plus a resolved
  Copilot-authored `pending-decision` entry whose resolver is not trusted
  (otherwise resolution satisfies its own Clause 2 without a fresh
  disposition); it never covers a non-Copilot thread or any
  `missingRegularComments` entry, so this check stays necessary even when
  that one passes. Treat
  a missing or malformed `dispositionEvidence` object, or a non-list
  `missingRegularComments`/`missingThreads`, as unmet, never vacuously
  satisfied. A `route: return-to-e1` result routes to E1/E4 with that
  evidence — except the ack-only override below.

  Disposition-evidence ack-only override: when
  `dispositionEvidence.soleCauseAckOnlyPostDisposition` is `true` (every
  blocking item is a `missingThreads` entry with
  `ackOnlyPostDisposition: true`, `missingRegularComments` empty),
  autopilot may deterministically
  override `return-to-e1` and proceed on the current HEAD SHA. Distinct
  from the `reviewCurrency` carve-out above (E1-snapshot staleness) and
  applied by the agent, not `pre-merge-readiness`'s own rollup. The
  signal never changes `route` itself; any other blocking cause makes it
  `false`, and the gate still routes to E1/E4. Fails closed: an unusable
  check makes this condition unmet. When the return-to-e1 also carried
  `missing-watermark`, evaluate this override only on the snapshot the
  missing-watermark sequence above refreshed.
- **Closing-set and impact-checklist re-verification**:
  `closingSet`/`closing-set` evidences this section's re-run of
  D3.5 steps 6-7 only; re-derive D3.7 below locally.
  D3.5/D3.7 read local state: first fetch the PR head with
  `git fetch origin +refs/pull/{pr-number}/head:refs/remotes/origin/pull/{pr-number}/head`
  under the [clone-scoped lock](../../docs/idd-helper-scripts.md#clone-scoped-lock)
  when workers share the clone. A failed fetch holds; if
  `git rev-parse refs/remotes/origin/pull/{pr-number}/head` is not
  `$PR_HEAD_SHA`, the PR moved: return to E1. The claim gate must confirm
  `git branch --show-current` is `{branch-name}`; else hold.
  Require empty `git status --porcelain`; else hold.
  The shadow-path check that F3 cites is the pipeline below, including
  its ignored-path rerun, run against `$PR_HEAD_SHA`. Under
  `set -o pipefail`, run
  `git ls-tree -r -z --full-tree --name-only "$PR_HEAD_SHA" |
  (cd "$(git rev-parse --show-toplevel)" &&
  GIT_LITERAL_PATHSPECS=1 xargs -0 git ls-files -z -o --exclude-standard --)`
  and again with `-o -i --exclude-standard`; any output or failure holds. Then
  `git rev-parse HEAD` must equal `$PR_HEAD_SHA`; if HEAD is instead
  behind it (`git merge-base --is-ancestor HEAD "$PR_HEAD_SHA"`),
  re-validate the claim, run `git merge --ff-only "$PR_HEAD_SHA"` and
  require equality again, else hold. Any other relation holds; never run
  `git reset`. Then re-run
  `idd-pr-submit.instructions.md`'s D3.5 steps
  6-7 (the `closingIssuesReferences` set comparison and the
  commit-message closing-keyword scan) and D3.7 (the
  IDD-impact-checklist re-derivation) against that HEAD. Skip D3.5
  steps 6-7 under D3.5's own non-default-`{development-branch}`
  exemption. On a mismatch: for a closing-set drift, apply D3.5 step
  6's own remediation, except a missing entry it classes as pending
  registration (`kurone-kito/idd-skill#3632`), which is no drift: keep
  polling the `closing-set` blocker, no repair or hold; for a stray
  commit-message match, apply D3.5 step 7's own remediation (amend or
  rebase); for a checklist drift, apply D3.7's own mismatch handling.
  If the fix amended or rebased a commit (changing HEAD), return to
  this list's first condition instead of only repeating it — the new
  HEAD invalidates the checks above. Otherwise, repeat this condition
  once. If it still fails (pending registration excepted), post a hold
  note and stop — do not proceed to F3.

When any F2 condition routes to a hold/stop or back to E1/E14, update
the digest after recording the blocking evidence and before
stopping/returning: `Phase` to the failing check, `Open blockers` to
the unmet condition, `Next action` to the required
reviewer/CI/advisory/maintainer/agent action, `Authoritative by` to the
F2 evidence fetched. If every condition is satisfied, do **not** edit
the digest before F3 — carry the F2 snapshot forward unchanged for
F3's freshness check.

Note: `required_approvals` is ruleset-fetched; only `CHANGES_REQUESTED`
and missing CODEOWNER approvals block. When satisfied, record the
live-fetch result as the **F2 snapshot** — current PR HEAD SHA
(`{f2-head-SHA}`), highest `updatedAt` across fetched items
(`{f2-max-activity-updatedAt}`, `none` if empty), total item count
(`{f2-total-item-count}`), latest passing CI timestamp for HEAD, as E1 selects it
(`{f2-latest-ci-completed-at|none}`) — carry all four into the handoff
phase, then proceed to `idd-merge-handoff.instructions.md`.
