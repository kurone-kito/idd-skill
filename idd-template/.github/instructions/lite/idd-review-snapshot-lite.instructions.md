# IDD — Review Snapshot Phase (Lite) (E1-E3)

Lite profile for claimed PRs.

## Helper runtime contract

- Missing, failing, or disagreeing helpers: stop and ask; never fall back
  silently to prose.
- `instructions-only` uses `idd-review-snapshot.instructions.md`.

## Triage hand-off boundary (E4-E8 excluded)

Fetch/route; never classify/decide. Non-empty E3 hands off to
`idd-review-triage.instructions.md`. Deferred Step 2 carries the E1
SHA, activity baseline, `watermark deferred`, and reason; E14 uses it
temporarily, never as a `review-watermark`. Missing: rerun E1; never
branch-sync/F1/F2 unverified.

## Stop-and-ask conditions

- The active claim is ambiguous, disputed, or lost.
- A required helper is missing, fails, returns invalid JSON, or
  disagrees with live state.
- The claim-lock helper reports a collision.

## Pre-mutation guard

Before any commit, comment, marker post, reply, resolve, or other
GitHub side effect, confirm all:

1. The active claim still uses this session's claim id.
2. If this session posted an activation nonce for the current claim,
   confirm it still wins (no later trusted marker for this claim id
   won the tie-break instead).
3. The current directory is the sibling worktree for the claimed branch.
4. `git branch --show-current` equals the claimed branch.
5. Acquire the worktree-local claim lock with the profile-selected
   `claim-lock` helper (`node scripts/claim-lock.mjs --acquire
   --worktree <this-worktree-path> --agent-id <id> --claim-id <id>`, or
   its `idd:claim-lock` package-manager form, or the profile-selected
   equivalent (see `docs/idd-helper-scripts.md`). A `collision` result is
   fail-closed: stop rather than proceed. Then, separately, run
   `--read-tokens --worktree <this-worktree-path> --claim-id <id>`
   and require `present: true` with no `malformed`; otherwise recover
   per `docs/idd-helper-scripts.md` (gated: each step succeeds,
   `reacquired: true` both ends), else stop.
6. If any check fails, stop.

## E1 — Fetch review items into ReviewItems_snapshot

### CI-completion precondition (for Step 2)

Under `reviewPolicy: quiet-window`, require `ci-wait-state` and its
`requiredChecks.status` rules here, plus a `reviewWait.outcome` of
`SKIPPED`, `EARLY_EXIT`, or `QUIET_ELAPSED`; `WAIT` is advisory pending
(E14). Run AW1 for `reviewWait`, but ignore the `outcome`,
`copilotRecovery`, `lastCopilotCommit`, and `staleRequestRecovery`
requirements below. Once per head, E14 included, request
`reviewWait.requestReviewers` per
[requesting reviews](../../../docs/idd-review-policy-profiles.md#requesting-reviews),
then rerun AW1 and use its `reviewWait.outcome`.

Run AW1 (`advisory-wait-state`) with `--pr`, `--claim-id`, `--agent-id`,
`--trusted-marker-logins`, then profile-selected `ci-wait-state` with
`--pr` (plus `--global-only` if global-only; see
`docs/idd-helper-scripts.md`). `requiredChecks.status: success`;
`no-required-checks` only with non-empty all-success `checks[]`, or with
exact `allowedByPolicySetting: ciGate.allowNoRequiredChecksInGlobalOnly`
and empty `checks[]`; `pending`/`failing`/`missing` defer Step 2,
as do `outcome` `WAIT`, `REQUEST_NEEDED`, `RECOVERY_NEEDED`, and
`DISPOSITION_NEEDED`
(#4070). Require `outcome: SATISFIED`, or `CAP_EXHAUSTED` with
`capExhaustedRoute: phase-specific`. Any other `requiredChecks.status`
or `outcome`: stop/ask. Require
`copilotRecovery.activeClaimProvided: true`; same-head:
`lastCopilotCommit == prHeadSha`, off-head needs
`staleRequestRecovery.action` `not-applicable` or completed AW3-S/cap;
`attempt`: stop and hand off to full; never E15; `hold`: stop/ask. Take
Steps 1 and 3;
use E15 for CI, E14 for advisory (E14 first when both pending).
If incomplete, skip Step 2, wait before branch-sync/F2, then post from
E1.

### Step 1 — Snapshot the activity universe

1. Read the current PR HEAD SHA and base ref once — `gh pr view
   {pr-number} --json headRefOid,baseRefName --jq
   '[.headRefOid,.baseRefName] | @tsv'` — and store them as
   `{head-SHA}` and `{base-ref-name}`. Re-read either ref only for the
   manual Step 2 comparison or the deferred E3 HEAD check; otherwise reuse.
2. Run the profile-selected `review-activity-snapshot` helper for
   `{head-SHA}`, `{max-activity-updatedAt}`, `{total-item-count}`, and
   `{latest-ci-completed-at}`: `node
   scripts/review-activity-snapshot.mjs --pr {pr-number}
   --trusted-marker-logins "<trusted-login-1>,<trusted-login-2>"`, or its
   package-manager equivalent. It supplies Step 2 data and
   `embeddedFindings` for Step 3; raw triage fetch remains required.
   Use `latestPassingCiCompletedAt`, not the latest completion.
3. Independently fetch, in one pass before filtering: every review
   thread (resolved or not — paginate until `hasNextPage` is `false`,
   never stop at a fixed page size), every review body submission, and
   every regular PR comment. Keep raw review rows for the Step 2
   comparison; Step 3 filters this raw set.
4. From that raw set, exclude trusted-agent operational marker comments
   whose body starts with one of these prefixes, authored by a trusted
   marker actor:
   - `<!-- review-watermark:`
   - `<!-- review-baseline:`
   - `<!-- zero-accepted-path-a-gate:`
   - `<!-- claimed-by:`
   - `<!-- unclaimed-by:`
   - `advisory-wait:`
   - `advisory-wait-recovery:`
   - `<!-- advisory-wait:`
   - `advisory-reroll:`
   - `review-ack:`
   - `review-wait-skip:`
   - `copilot-unavailable:`
   - `<!-- idd-external-check-waiver:` (also from
     `github-actions[bot]` when that login is not configured)
   - `<!-- idd-local-validation-evidence:`
   - the live-status digest (any form)

   Never exclude an untrusted-author marker-shaped comment; flag it as
   suspicious if it affects a decision.
5. Fetch bot activity; lite F2 skips
   `secondaryQuietWindow`.

### Step 2 — Record the watermark

After deferral, repeat Step 1 for fresh CI time and activity boundary.

Prefer the one-command path:

```sh
node scripts/post-idd-marker.mjs --type watermark --from-pr {pr-number} \
  --expected-head-sha {head-SHA} --prior-base-ref {base-ref-name} \
  --agent-id <id> --claim-id <id> \
  --trusted-marker-logins "<trusted-login-1>,<trusted-login-2>" \
  --operation-local --prior-head-sha {head-SHA} \
  --prior-total-item-count {total-item-count} \
  --prior-max-activity-at {max-activity-updatedAt} --apply
```

Add `--global-only` if needed. Use the exact Step 1 HEAD, base ref, and
all three boundaries. `refuse` or moved HEAD: do not post; repeat Step 1 and
re-triage. `defer`: do not post; follow the CI-incomplete route and
refresh Step 1.

Manual: six fields; no `--operation-local`; `--from-pr` adds base
([ref](../../../docs/idd-helper-scripts.md)). Run the
[query](../idd-review-snapshot.instructions.md#manual-ci-fallback) and
apply its page, ref, producer, and latest-pass rules. Post only if Step 1
refs/activity/count match and the latest passing CI timestamp equals
Step 1's `{latest-ci-completed-at}`, no new uncovered items exist, and CI
passes; otherwise repeat Step 1 and re-triage.

Otherwise skip Step 2 and use E15/E14.

Exact body: `<!-- review-watermark: {agent-id} {claim-id} {head-SHA}
{max-activity-updatedAt|none} {total-item-count}
{latest-ci-completed-at|none} -->`, a blank line, then
`_{agent-id}: review triage snapshot — IDD automation marker. Do not edit._`
in the PR's language (English if ambiguous). Nothing follows the note.

After watermark verification, re-fetch all review pages before cleanup
or Step 3. Compare human rows to Step 1 by ID, author, state, commit,
submission time, and body; any change restarts E1.

On resume, restore only the latest trusted same-claim watermark.
Missing/legacy means rerun E1; never use or hide another claim's marker.

After the new watermark is verified, minimize every strictly older
trusted same-claim `review-watermark`/`review-baseline` comment as
`OUTDATED`: `node scripts/minimize-superseded-markers.mjs
--subject-ids "<id1>,<id2>,..." --classifier OUTDATED
--trusted-marker-logins "<trusted-login-1>,<trusted-login-2>" --apply`.
Skip this cleanup (not a stop condition) when the watermark is
unverified, no candidate exists, or the helper is unavailable; F4 catches
leftovers. Never hide a different-claim watermark here.

Do not edit the live status digest after this watermark unless the next
route is E1, an F3-blocked reroute to F1/D4, a hold/stop, or post-merge
cleanup; an edit counts as new activity and forces a fresh E1 snapshot.

### Step 3 — Filter into ReviewItems_snapshot

Select raw Step 1 items; record each source URL:

- **Unresolved threads** (`isResolved=false`): exclude if the last
  substantive reply is an IDD agent or PR author without a later reviewer
  reply, unless a reviewer reopened it or an IDD reply starts
  `**Awaiting maintainer decision**`.
- **Review bodies:** for `CHANGES_REQUESTED`, exclude only reviews already
  replied to and re-review-requested in E13/E14.
- **Bot `COMMENTED` bodies:** CodeRabbit adds one PATH B item per uncovered
  `embeddedFindings[].uncoveredCount`; other bots' threadless, file/line-cited
  findings are PATH A. Refs #2197 and #2559.
- **Human `COMMENTED` bodies:** reviews source findings; regular comments
  show settlements. Select each substantive, unsettled defect/risk/request
  as PATH A; omit praise, acknowledgements, status, and selected-thread
  duplicates. Split claims with evidence; identify by cited `path:line` or
  unique title. A trusted, unedited, stamped E6/E13 reply, direct or via
  thread, must name the exact review URL and item identity, supplementing
  both formats. E6 `**Rejected**` after review or
  `**Rejection confirmed by maintainer**` after a qualifying response
  settles; E5 `**Accepted**` stays selected until post-fix E13
  `**Accepted**`. Keep absent/ambiguous matches and
  `**Awaiting maintainer decision**` selected. `COMMENTED` is not approval
  or a formal-state/`CHANGES_REQUESTED` gate change.
- **Regular comments:** include if the last speaker isn't an IDD agent and
  you haven't replied later, or the latest IDD-agent reply starts
  with `**Awaiting maintainer decision**` — exclude periodic bots; keep
  Copilot/CI comments as PATH B, including E6 notices.

Resolved threads: path, claim, URL, disposition. Cover same-claim bodies at
cited path, or exact unique title without `path:line`; topic never matches.
Require resolution and identity reply above.
Keep selected unless E13's fix is reachable from current HEAD or E6
rejection/confirmation remains valid there.

## E2 — Critique pass

Run one critique pass on the branch's changes every E1-E3 pass.
Add newly found issues to
ReviewItems_snapshot.

Per-agent E2: bound delegated waits by `critiqueLoop.subagentWaitCeiling`
(`PT20M` default) with harness timeout (#3449), not wrapper;
shell-delegate unchanged. Clean background waits; suppress late output.
On timeout/cancel/interruption/error without findings, self-critique;
record failure/risk, never clean or phase-level wait. Without a bound or
cleanup, self-critique; record risk/no return.

Apply both applicable lenses: **Mutation / write-side** (helper mutates
GitHub/Git or merges) — fail-closed inputs; validate/execute scope parity;
unsafe-output suppression; schema strictness parity. **Gate-mirroring**
(predicts, mirrors, or pre-checks a gate) — validation-path parity;
complete inputs; whole-identity comparison; snapshot identity;
point-in-time parity.

**Incremental scope**: later same-claim E2 passes may review only the diff
since the prior head when its same-claim baseline's GraphQL
`lastEditedAt` is proven `null` via node id/`includeEditState`. Otherwise use a
full-branch diff after failed proof, rebase, multi-fix batch, non-ancestor
baseline, or claim change. Never infer edit state from body,
`updatedAt`, author, or claim. `ReviewItems_snapshot` is session-local;
inherit prior-claim critique findings only from reviewer-visible comments.

Before critique, set `{e2-review-head-SHA}` to Step 1's `{head-SHA}`;
do not capture another HEAD. Reread HEAD before posting. If it changed,
discard the pass and return to E1; otherwise post a baseline pinned to
the captured SHA: `node
scripts/post-idd-marker.mjs --type baseline --target pr {pr-number}
--agent-id <id> --claim-id <id> --sha {e2-review-head-SHA} --apply`, or
the package-manager equivalent. Reread HEAD after posting and return to
E1 if it changed. Rendered body:

```markdown
<!-- review-baseline: {agent-id} {claim-id} {SHA} -->

_{agent-id}: critique baseline — IDD automation marker. Do not edit._
```

Match the PR body's language; nothing may follow the note.

## E3 — Empty/non-empty routing

When Step 2 was deferred, reread the live PR HEAD before E3. A mismatch
with Step 1's `{head-SHA}` returns to E1 for a fresh snapshot; never route
stale items into E3/E4.

- **Empty + ready** → F1, not triage. **Empty + deferred** → E14
  for advisory, E15 for CI; if both wait, E14 first. Then E1 before
  F1/F2. **Non-empty** → stop; E4 triage.

## Cold-start ReviewItems_snapshot reconstruction

Read this entering E4/E9 without this episode's ReviewItems_snapshot
(lost/restarted session, or mid-review delegation hand-off).

**Procedure**: rerun E1 Steps 1-3 (post watermark only when eligible;
never twice); run edge case 2 steps 1-3 unconditionally before E3, then E2/E3. On
non-empty E3, finish E4-E8 before E9; run any edge-case-1 E14 after
edge-case-2 push, if any, against post-push HEAD, before branch-sync.

**Edge case 1 — item with no completed disposition.** Covers a lost
session mid-classification, a landed-but-unreplied E12 push, or a
`CHANGES_REQUESTED` body missing only its E14 request. Already has an
E13 `**Accepted** — fixed in` reply with no reviewer reply/reopen
since → skip reclassification, straight to E14. Otherwise
Step 3/E4-E8 decide as usual, flagging whether a commit newer than the
item's timestamp touches its anchored path(s) (thread `path` or a
file named in a regular comment's context) and fixes it (a lost E12
push, or edge case 2's diff below): a match reads **false** against
E5's claim-truth test by design, so an in-scope reviewer-feedback
PATH A item can Accept, not wrongly Reject, and cite it (cap
included) — E9 skipped, E13 still cites it. No match: never coverage,
normal handling applies.

**Edge case 2 — an E9 fix committed but not pushed.** GitHub can't see
this; an empty E3 alone isn't proof nothing needs recovery (F2
holds on a local HEAD ahead of the PR). Run unconditionally in the same
surviving claimed worktree:

1. `PR_HEAD` = Step 1's stored `{head-SHA}` — never re-fetch (races an
   external rewrite).
2. `git merge-base --is-ancestor "$PR_HEAD" HEAD` — failure (rewrite,
   diverged worktree): stop and ask, never fall through to edge case 1.
3. `git status --porcelain` must be clean — dirty can't attribute
   lines to items: stop and ask, never guess.
4. `git log "$PR_HEAD"..HEAD` non-empty: record the diff (edge case 1
   covers it too); it still needs E10-E12 to validate and push before
   branch-sync. **E3 empty**: resume at E10, not E12 (a cold session
   can't know if E10's critique already ran; fail-closed governs).
   **E3 non-empty**: hand off E4-E8 first; the receiving flow's own E8
   decides E9, but E10-E12 for the diff still runs even if E8 accepts
   zero items.

Clean worktree, no local-ahead commits: E3's routing applies unchanged;
a fresh or lost worktree falls back to edge case 1, re-triaged.
