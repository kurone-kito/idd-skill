# IDD — Copilot Advisory-Wait Protocol

Shared advisory-wait protocol used by **D4**
(`idd-pr-submit.instructions.md`), **E14**
(`idd-review-fix.instructions.md`), **F2** (`idd-pre-merge.instructions.md`),
and **F3** (`idd-merge.instructions.md`). Policy constants (cap/windows)
are named in
[`docs/policy-constants.md`](../../docs/policy-constants.md); this file
owns behavior; `advisoryWait.exemptBotAuthoredPrs` is convergence-only.

**Under `reviewPolicy: quiet-window`**, this file applies to no caller;
follow
[Quiet-Window Profile](../../docs/idd-review-policy-profiles.md#quiet-window-profile)
instead (`helperRuntime` absent: its helper-free procedure).

## Scope — Copilot-only settle/wait window

This protocol's settle/wait window covers **Copilot only**. Other
`advisoryBotLogins` get **no** wait window in this file. A configured
`advisoryWait.secondaryQuietWindow` is F2's separate
`secondary-quiet-window` blocker (`idd-pre-merge.instructions.md` holds
its elapsed-window rule). It is an elapsed-window check, not a poll
until any secondary bot reaches HEAD. Unset never adds it.

For non-Copilot bots, late findings still use the **E1 snapshot +
`review-watermark` delta**, re-checked by F2/F3, which forbids a
bare CI-green merge without a fresh covering snapshot.

**Do not build a substitute wait for a non-primary bot.** A poll
on any bot but `advisoryWait.primaryBotLogin` is not this protocol:
no caps, timeouts, or hold routes, and the bot may never review. Use
the E1 net above; the F2 elapsed-window blocker is not a substitute.

## Fast path — common case

The advisory bot usually reviews current HEAD within minutes, reducing
the gate to one check: poll `LAST_COPILOT_COMMIT`; once it equals
`PR_HEAD_SHA`, the gate is **SATISFIED** unless **DISPOSITION_NEEDED**.
Otherwise, skip the AW2-AW5 machinery and take the caller's `SATISFIED`
action from the [caller mapping](#caller-mapping) table (shared by the
canonical path and shell-fallback AW3 row one). Enter the full protocol
below **only** when `LAST_COPILOT_COMMIT != PR_HEAD_SHA`.

Keep the wait cheap per the
[wake-up discipline](idd-ci.instructions.md#wake-up-discipline): wait in the
foreground unless the topology-safety condition holds, and batch post-wait
actions into one turn.

## 1. Canonical path (helper-first)

Use the profile-selected command from `docs/idd-helper-scripts.md`; it
always takes the four options below.

```sh
node scripts/advisory-wait-state.mjs \
  --pr <pr-number> \
  --claim-id <claim-id> --agent-id <agent-id> \
  --trusted-marker-logins "<trusted-login-1>,<trusted-login-2>"
```

Contract: `docs/idd-helper-scripts.md#stable-helper-evidence-outputs`
and `schemas/advisory-wait-state.schema.json`.

Required helper fields: `protocolVersion`, `prHeadSha`,
`lastCopilotCommit`, `copilotPending`, `copilotPendingCoversHead`,
`outcome`, `f3Outcome`, `secondaryBotLogin`, `secondaryBotLogins`,
`secondaryRequestLogins`, `secondaryRequestNeeded`, `now`, `requestCap`,
`pendingWindowMinutes`, `settledWindowMinutes`, `pollIntervalMinutes`,
`capExhaustedRoute`, `elapsedMinutes`, `sameHeadMarkerPresent`,
`sameHeadRequestMarkerPresent`, `earliestSameHeadAt`,
`sameHeadMarkerCount`, `requestMarkerCount`, `trustedMarkerSummary`.

The four secondary fields are always emitted (empty, `false` or `[]` when no
secondary bot is configured), sit outside the `outcome`/`f3Outcome` enums, and
never gate (see **Secondary advisory bot supplement**): `secondaryBotLogin`
(single login only), `secondaryBotLogins` (full list), `secondaryRequestLogins`
(still-unrequested subset), `secondaryRequestNeeded` (true iff non-empty).

Allowed `outcome`/`f3Outcome` values: `SATISFIED`, `REQUEST_NEEDED`,
`RECOVERY_NEEDED`, `CAP_EXHAUSTED`, `WAIT`, `DISPOSITION_NEEDED`
(#4070; never `SATISFIED`; also on same-head disagreement). `HOLD` is a protocol-level
routing state for AW4/AW5 fail-closed stops only — caller-derived, not
emitted by helper enums.

Resolve the policy from helper output when available; otherwise read
`advisoryWait.*` from `.github/idd/config.json` at the PR's base ref, never
the PR branch's working tree (`<base-ref>` is the PR's `baseRefName`):

```sh
gh api --method GET -H "Accept: application/vnd.github.raw+json" \
  "repos/<owner>/<repo>/contents/.github/idd/config.json" -f "ref=<base-ref>"
```

Omitted keys keep the distributed defaults in `docs/policy-constants.md`, as
does a missing file (exit 1 with `HTTP 404`). Any other failure of that read
cannot establish safe evidence: hold via AW4. That covers a non-zero exit
without `HTTP 404` (a failed call can still print an error body) and an exit 0
whose body is not a JSON object. The constants: `REQUEST_CAP`,
`PENDING_WINDOW_MINUTES`, `SETTLED_WINDOW_MINUTES`, `POLL_INTERVAL_MINUTES`,
`CAP_EXHAUSTED_ROUTE`.

`CAP_EXHAUSTED_ROUTE` must remain fail-closed: `phase-specific`
(default) — E14 skips to E15, F2/F3 hold; `hold` — E14, F2, and F3 all
hold on `CAP_EXHAUSTED`.

**Diagnostic note**: if every recovery route below fails
identically and repeatedly, check for an org-level Copilot review-quota
outage (e.g. via status page or an org admin surface) before retrying.

### Caller mapping

<!-- dprint-ignore-start -->
| Outcome | D4 | E14 | F2 | F3 |
| --- | --- | --- | --- | --- |
| `SATISFIED` | `lastCopilotCommit` matches HEAD: rerun `idd-advisory-convergence`; resume D4. Elapsed-window `SATISFIED`: consult AW3-S first (see D4); `attempt` runs its cycle; then exit CI-wait; proceed to E1 | proceed to E15 | continue to CI check | proceed with merge |
| `DISPOSITION_NEEDED` (#4070) | exit CI-wait; proceed to E1 | answer cited items (E6), or review-ack an unreadable review; rerun AW1 | return to E14 | do not merge |
| `REQUEST_NEEDED` | `copilotPending` false: E14 guarded registration, then marker after evidence; resume D4. `copilotPending` true: exit CI-wait; proceed to E1 | request Copilot + marker + poll | return to E14 | return to E14 |
| `RECOVERY_NEEDED` | exit CI-wait; proceed to E1 | post recovery marker + poll | post recovery marker + poll | post recovery marker; return to F2 |
| `CAP_EXHAUSTED` | exit CI-wait; proceed to E1 | use `CAP_EXHAUSTED_ROUTE` | post cap-exhausted hold and stop | post cap-exhausted hold and stop |
| `WAIT` | wait for Copilot's review; rerun `idd-advisory-convergence`; resume D4 | continue polling | poll then restart F2 from top | do not merge; return to F2 |
| `HOLD` | post hold and stop | post hold and stop | post hold and stop | post hold and stop |
<!-- dprint-ignore-end -->

A caller that reads `outcome` may wait inside the helper with
`--wait <duration>` (at most `PT8M`): set the execution-timeout override near
the tool's ceiling, not its default (`idd-ci.instructions.md`), and re-issue
the call while `waitEnded` is `bound-elapsed` or when the tool ended it.

### Secondary advisory bot supplement (non-gating)

Orthogonal to the table above: changes no `outcome`/`f3Outcome` or
route, never satisfies the primary gate, posts no `advisory-wait`
marker. A bot check alone never confirms review of current HEAD.
`advisoryWait.secondaryBotLogin` accepts one login or a list; request every
`secondaryRequestLogins` entry, not only the first, never polling any, except the
E12 first-push hold when `advisoryWait.firstFixPushSecondaryWait` is set.
Trigger condition and per-login procedure:
`idd-review-fix.instructions.md`'s E14 step 5.

### F3-specific interpretation

**Precedence**: when helper output is valid, **F3 uses `f3Outcome`
exclusively**, except the pair below; `Outcome` governs **E14**, **F2**,
and shell-fallback rows. For that pair, the bullet overrides the SATISFIED row.

- If `copilotPending` is `false`, F3 treats advisory wait as satisfied,
  except `DISPOSITION_NEEDED`: do not merge; return to E14.
- If `copilotPending` is `true`, F3 must not merge on `WAIT`,
  `REQUEST_NEEDED`, or `RECOVERY_NEEDED`.
- `f3Outcome` `WAIT` with `outcome` `SATISFIED` (GraphQL-only, at or past
  the pending window): do not merge; stop with no marker of its own.

## 2. Fail-closed fallback trigger

Do **not** proceed on helper output unless all required fields and
enums are valid and consistent with protocol expectations. Switch to
shell fallback (AW1-AW5) immediately if: helper is unavailable, exits
non-zero, or returns invalid JSON; required fields are missing; an
enum value is outside the allowed set; or helper evidence disagrees
with live state in a way that affects routing.

If fallback cannot establish safe evidence, route to hold (`AW4` or
`AW5`) and stop.

## 3. Shell fallback (AW1-AW5)

Use this path whenever helper-first cannot be trusted.

### AW1 — Copilot review state

AW3 inputs:

- `LAST_COPILOT_COMMIT` — `commit_id` of the latest Copilot review
  (empty if none); equals `PR_HEAD_SHA` short-circuits to **SATISFIED**
  unless any same-head review is not a v2 overview, has suppressed
  items, or holds a cited item: hold (AW4).
- `COPILOT_PENDING` — `true` if Copilot is in `requested_reviewers`.
  `LAST_COPILOT_COMMIT == PR_HEAD_SHA` is **SATISFIED** unless AW1 holds.
- `COPILOT_PENDING_COVERS_HEAD` — `true` if the latest Copilot
  `review_requested` event follows current HEAD's `committed` event.
- `COPILOT_PENDING_GRAPHQL_ONLY` — `true` if only the GraphQL list names
  Copilot, unless the timeline covers HEAD without a Copilot review of it.

See [shell fallback AW1](../../docs/idd-advisory-wait-shell-fallback.md#aw1)
for commands.

### AW2 — Advisory marker evidence

AW3 inputs:

- `TRUSTED_MARKER_LOGIN_JSON` — JSON list of trusted marker logins:
  current actor, configured trusted actors, plus write/maintain/admin
  collaborators when `IDD_TRUST_COLLABORATOR_MARKERS` is on.
- `EARLIEST_SAME_HEAD_AT` — earliest `created_at` of a trusted marker
  matching `advisory-wait`, `advisory-wait-recovery`, or
  `<!-- advisory-wait: … -->` for current `PR_HEAD_SHA` (empty if none).
- `REQUEST_MARKER_COUNT` — count of trusted `advisory-wait` markers
  (excludes recovery markers).
- `SAME_HEAD_REQUEST_MARKER_PRESENT` (`#2327`) — `true` only when a
  trusted marker for current `PR_HEAD_SHA` is specifically the plain
  request form (`advisory-wait:`), excluding `advisory-wait-recovery:`.

See [shell fallback AW2](../../docs/idd-advisory-wait-shell-fallback.md#aw2)
for commands.

Rules:

- only trusted marker actors can start or extend advisory clocks
- same-head clock anchor is marker `created_at` (not embedded text)
- request-cap counting excludes recovery markers
- refresh AW2 evidence at each polling cycle
- never use commit author/committer timestamps as advisory proof

### AW3 — Decision table

Evaluate top-to-bottom; first match wins.

<!-- dprint-ignore-start -->
| `LAST_COPILOT_COMMIT` | `COPILOT_PENDING` | Marker state | Head proof / cap | Elapsed | Outcome |
| --- | --- | --- | --- | --- | --- |
| `== PR_HEAD_SHA` | any | any | any same-head review holds (AW1, #4070) | any | `HOLD` (AW4) |
| `== PR_HEAD_SHA` | any | any | any | any | `SATISFIED` |
| `!= PR_HEAD_SHA` | `"true"` | no same-head marker | `COPILOT_PENDING_COVERS_HEAD=true` | — | `RECOVERY_NEEDED` |
| `!= PR_HEAD_SHA` | `"true"` | no same-head marker | not proven; `REQUEST_MARKER_COUNT` < `REQUEST_CAP` | — | `REQUEST_NEEDED` |
| `!= PR_HEAD_SHA` | `"true"` | no same-head marker | not proven; `REQUEST_MARKER_COUNT` >= `REQUEST_CAP` | — | `CAP_EXHAUSTED` |
| `!= PR_HEAD_SHA` | `"true"` | marker exists | any | >= `PENDING_WINDOW_MINUTES` min | `SATISFIED` |
| `!= PR_HEAD_SHA` | `"true"` | marker exists | any | < `PENDING_WINDOW_MINUTES` min | `WAIT` |
| `!= PR_HEAD_SHA` | `"false"` | marker exists | GraphQL-only | any | `WAIT` |
| `!= PR_HEAD_SHA` | `"false"` | marker exists | any | >= `SETTLED_WINDOW_MINUTES` min | `SATISFIED` |
| `!= PR_HEAD_SHA` | `"false"` | marker exists | any | < `SETTLED_WINDOW_MINUTES` min | `WAIT` |
| `!= PR_HEAD_SHA` | `"false"` | no same-head marker | `REQUEST_MARKER_COUNT` >= `REQUEST_CAP` | — | `CAP_EXHAUSTED` |
| `!= PR_HEAD_SHA` | `"false"` | no same-head marker | `REQUEST_MARKER_COUNT` < `REQUEST_CAP` | — | `REQUEST_NEEDED` |
<!-- dprint-ignore-end -->

### AW3-R — Recovery marker

Use only when AW3 outcome is `RECOVERY_NEEDED`. Post:

```text
advisory-wait-recovery: {agent-id} {PR_HEAD_SHA} {ISO8601-recovery-time}
```

Helper-first via the profile-selected post-idd-marker command
(`--type advisory-recovery --target pr <pr-number> --agent-id <id>
--head-sha <PR_HEAD_SHA> --timestamp <ISO8601> --apply`) — emits the
plain-text form with no visible note so AW2 still matches. Manual
`POST`: [shell fallback AW3-R](../../docs/idd-advisory-wait-shell-fallback.md#aw3-r).
The same command posts the `advisory-wait:` request form (E14's
`REQUEST_NEEDED` marker) via `--type advisory` with the same fields.

Rules:

- do not request another Copilot review in this path
- advisory clock starts from marker comment `created_at`
- if marker cannot be posted/read, route to `AW4` recovery-failed hold

### AW3-S — Bounded stale-request recovery (`#1571`)

Fires for two unproven-coverage cases (`COPILOT_PENDING_COVERS_HEAD =
false` in both): the pending sub-case (`COPILOT_PENDING = true`, no
same-head marker) — E14's `REQUEST_NEEDED`-pending sub-case; and,
since `#2327`, the non-pending failed-to-register case (`COPILOT_PENDING
= false`, a same-head `advisory-wait:` request marker already exists,
and `SETTLED_WINDOW_MINUTES` has elapsed with no proof the request ever
reached Copilot). Both are distinct from `AW3-R` (proven coverage).
Bounds the cycle with the independent, per-HEAD recovery-cycle cap from
the
[terminal contract](#terminal-copilot-stall-recovery-contract-state-policy-markers-clock)
(default 2), not `REQUEST_CAP` (30) —
[why two paths](../../docs/idd-design-rationale.md#aw3-s-vs-aw3-r-why-two-recovery-paths).

**Eligibility.** With both active-claim arguments, require
schema-valid `staleRequestRecovery` (`action`, `reason`) and a
recognized `action`; missing/invalid evidence fails closed before
recovery or merge. Without both, keep the full budget and
`not-applicable` behavior. Then:
`"not-applicable"` → ordinary handling
unchanged; `"cap-exhausted"` → do **not** remove or re-request, handle
like `CAP_EXHAUSTED` (`CAP_EXHAUSTED_ROUTE`); `"attempt"` → run the
cycle below. Without helper runtime, derive the same decision from
AW1-AW2 plus the terminal contract's remaining budget (trusted bound
`advisory-wait-recovery:` markers only). For the non-pending entry,
`AW2`'s `SAME_HEAD_REQUEST_MARKER_PRESENT` is required — a same-head
marker that is only the recovery form must never itself satisfy this
check (a prior cycle's own marker doesn't count). The non-pending
entry reuses `SETTLED_WINDOW_MINUTES` as its re-check budget; before it
elapses the classifier stays
`"not-applicable"`/`recheck-budget-unspent` — ordinary lag, not
failure.

**Bounded cycle** (only when `"attempt"`). Before each mutating step,
re-verify the active claim
([claim revalidation gate](idd-overview-core.instructions.md#claim-revalidation-gate))
and that HEAD hasn't moved since the attempt started; either failure
aborts without mutating or counting a cycle — discard and restart from
E1 against the new HEAD. Commands for every step (same request as
E14's **Primary advisory bot**):
[shell fallback AW3-S](../../docs/idd-advisory-wait-shell-fallback.md#aw3-s).

1. **Remove** the stale request. Skip this step for a non-pending entry
   (`#2327` — `COPILOT_PENDING` was already `false`, so nothing is
   pending to remove) and start at step 3 instead. Otherwise, if removal
   fails because the bot is no longer pending, re-run AW1-AW3 and
   re-evaluate `staleRequestRecovery`; if a DELETE can't resolve a User
   node, retry `gh pr edit --remove-reviewer` alone (step 4's budget);
   any other failure, or that retry's exhaustion, posts the
   `AW4` pending-refresh-failed hold and stops — no cycle counted.
2. **Verify** removal and current HEAD before proceeding.
3. **Request** Copilot again, same fallback pattern; preserve its return
   status for step 4's bounded rechecks.
4. **Verify association**: retain step 3's baselines, but require a new
   matching `review_requested` event after HEAD's `committed` event (the
   `COPILOT_PENDING_COVERS_HEAD` proof). A fresh request node is not tied
   to a commit and is insufficient for AW3-S. If absent, recheck only
   readable evidence (default: 3 attempts); unreadable is indeterminate —
   use AW4, with no marker or cycle count. Then:
   - **Pending entry**: still unproven → abort without marker/count and
     return to polling or E1; never tight-loop on lag.
   - **Non-pending entry** (`#2327`): a fresh event proves registration →
     abort without count; the next `COPILOT_PENDING_COVERS_HEAD` check
     picks it up. No fresh event in the short budget proves failure; the
     entry already spent `SETTLED_WINDOW_MINUTES` confirming silence, so
     proceed to step 5 and count the cycle.
5. **Post exactly one** bound marker, once step 4 concludes in a
   counted disposition — proven re-registration for a pending entry, or
   proven failure-to-register for a non-pending entry (`#2327`). `<n>`
   is `completedCycleCount + 1`; posting last avoids double-counting,
   since only marker **presence** counts toward budget.

**Ordinary counters are untouched**: excluded from `requestMarkerCount`
and `#1511`'s reroll accounting, but **does** count as a same-head
marker for the AW2 clock (blocking a same-HEAD second mutation).

### AW3-H — Hide superseded advisory-wait markers

After a new `advisory-wait`/`advisory-wait-recovery` marker is verified
for the current `PR_HEAD_SHA`, minimize every trusted prior marker of
the `advisory-wait:`/`advisory-wait-recovery:`/`<!-- advisory-wait:`/
`advisory-reroll:` family whose embedded HEAD SHA does **not** match,
as `OUTDATED` (cuts F4 backlog and review-page noise). Find candidate
IDs (trusted markers of that family with a differing embedded SHA),
then call the minimize-markers
command:
[shell fallback AW3-H](../../docs/idd-advisory-wait-shell-fallback.md#aw3-h).

Skip entirely if the new marker was not verified, the candidate set is
empty, or the helper is unavailable — F4 cleanup catches them later.
Never hide a marker for the **current** `PR_HEAD_SHA`: AW2's
`EARLIEST_SAME_HEAD_AT` anchor needs at least one visible same-head
marker.

### AW4 — Hold templates

#### Pending refresh failed

> Copilot review is pending, but the PR timeline does not prove the
> request was created after HEAD `{PR_HEAD_SHA}`, and E14 could not
> refresh it. A maintainer must verify or request the Copilot review
> before this can continue. Do not merge until resolved.

#### Recovery failed

> Copilot review is pending for HEAD `{PR_HEAD_SHA}` but no
> advisory-wait marker can be posted or read. A maintainer must verify
> the Copilot advisory-wait state before this can continue. Do not
> merge until resolved.

#### Cap exhausted

> The configured per-PR Copilot re-review cap is exhausted. A maintainer must
> manually request and evaluate a Copilot review before merge.

### AW5 — Missing-marker recovery during polling

If `EARLIEST_SAME_HEAD_AT` becomes empty during active polling, post
this hold and stop:

> Advisory-wait marker for HEAD `{PR_HEAD_SHA}` is missing during
> polling; elapsed time cannot be computed. A maintainer must verify
> the Copilot advisory-wait state before this can continue.

## AW6 — Same-HEAD advisory reroll

F2-only (`#1511`) on `sameHeadReroll.eligible`; see
`docs/idd-helper-scripts.md`. `requestable`: post the marker below
**before** requesting review, then poll (not E14's loop).
`inFlight`: poll only. Else F2's route; `!inFlight`: E1.

```text
advisory-reroll: {agent-id} {PR_HEAD_SHA} {ISO8601-requested-at}
```

Plain text, no HTML comment (matches `advisory-wait:`'s shape).
Helper-first: profile-selected post-idd-marker command (`--type advisory-reroll
--target pr <pr-number> --agent-id <id> --head-sha <PR_HEAD_SHA>
--timestamp <ISO8601> --apply`); manual `POST` is fallback. If it
cannot be posted or verified, fail closed to AW4's **Recovery failed**
hold.

**`suppressedCount` unvalidated**: `#1511` is `itemCount`-only; reroll
never zeroed it in `kurone-kito/lints-config` PRs `#243`/`#245`
(2026-08-10/11). The review-ack escape hatch below (PR `#2054`, issue
`#2050`) covers it; the reroll itself still does not zero the count.

**Already-handled escape hatch**: when the blocking suppressed
finding(s) have already been read and handled, a reroll is
unnecessary — post a trusted `review-ack:` marker instead; see
`idd-review-triage.instructions.md`'s `review-ack:` paragraph (E6).

**Declined head (`#4142`)**: a `decline-no-reviewable-files` review on HEAD is a
terminal decline, not a review: with an active claim, `COPILOT_UNAVAILABLE`
applies at once, with no recovery marker or window wait; a trusted `review-ack:`
is still required.

## Terminal Copilot stall-recovery contract (state, policy, markers, clock)

`#1572` defines the state/policy/marker contract for a terminal
`COPILOT_UNAVAILABLE` signal that `AW3-S` above gates via its bounded
recovery cycle — either of `AW3-S`'s two entry conditions (pending, or
`#2327`'s non-pending failed-to-register case) posts the same bound
`advisory-wait-recovery:` marker, so this contract's counting and clock
below are unaffected by which one produced a given completed cycle
([why a separate signal](../../docs/idd-design-rationale.md#terminal-copilot-stall-recovery-contract-why-a-separate-signal)).
`AW3-S`'s `"cap-exhausted"` still falls back to `CAP_EXHAUSTED_ROUTE`,
not [Terminal routing](#terminal-routing-1570) below — cycle exhaustion
alone never proves `COPILOT_UNAVAILABLE` (see **State**).

- **Policy**: `advisoryWait.recoveryCycleCap` (integer ≥ 1, default
  **2**) bounds completed recovery cycles per PR HEAD;
  `advisoryWait.terminalWindow` (ISO 8601 duration, default **`PT12H`**)
  is the post-exhaustion window before state can turn terminal.
- **Markers, trust-filtering, clock anchor**: full grammar/criteria in
  [helper scripts](../../docs/idd-helper-scripts.md#advisory-wait-evidence).
  Brief: a bound `advisory-wait-recovery:` marker (`{agent-id}
  {PR_HEAD_SHA} {ISO8601-timestamp} claim:{claim-id} attempt:{n}`)
  counts only from a trusted actor with matching claim/HEAD; the clock
  anchors on the earliest qualifying marker; remaining budget = cap
  minus completed-cycle count. Post with the profile-selected
  post-idd-marker command (`--type advisory-recovery --claim-id <id>
  --attempt <n>`, plus `--agent-id --head-sha --timestamp`).
- **State**: `COPILOT_UNAVAILABLE` only when all three hold, from
  trusted evidence — cap exhausted (`completedCycleCount >= cap`),
  terminal window elapsed since the anchor, and no current-HEAD
  Copilot review (`lastCopilotCommit != PR_HEAD_SHA`), or the declined
  head below (`#4142`). Any missing or ambiguous evidence fails closed
  to `NOT_TERMINAL` with a machine-readable reason.
- **Non-bypass by construction**: `COPILOT_UNAVAILABLE` is structurally
  independent of every advisory-satisfied field (`outcome`, `f3Outcome`,
  future rollups) — neither derives from the other. Consumers may treat
  it only as waiver _eligibility_, never as satisfaction or readiness
  on its own.

### Terminal routing (`#1570`)

One `idd-external-check-waiver:` marker (selector
`idd-advisory-convergence`, current HEAD, active claim/`none`) satisfies
both consumers: the CI check's `terminal` field (its waiver hatch opens
on `COPILOT_UNAVAILABLE` independent of `deadline.passed` — `ready`
still needs a valid waiver), and F2/F3's `advisoryWait.copilotUnavailable`/
`copilotUnavailableWaived` (`f3Outcome` unchanged; unwaived adds
`copilot-terminal-unavailable` to `blockers[]`, additive to
`advisory-wait` — do not merge on `f3Outcome: SATISFIED` alone here).
On the advisory-wait route, a GraphQL-only `WAIT` posts no marker; a
waiver does not clear it.

**Unwaived**: post this hold and stop (no E14 loop, no merge bypass):

> Copilot is terminally unavailable on HEAD `{PR_HEAD_SHA}`: the
> recovery cycle is exhausted and the terminal window elapsed with no
> current-HEAD review. A maintainer must post an
> `idd-external-check-waiver:` marker for selector
> `idd-advisory-convergence`, this HEAD, and active claim/`none` before
> merging.

**Waived**: rerun the existing `idd-advisory-convergence` run (never
`workflow_dispatch` — see
[rerun mechanics](idd-ci.instructions.md#rerun-mechanics)); both fields
recompute every call, so an expired/invalid marker reverts
automatically.

**Sustained outage (`#2320`)**: when `providerOutage.declarationTarget`
is configured and holds an active declaration for `idd-advisory-convergence`,
it substitutes for posting a per-pull-request waiver marker on this
one — this pull request's own terminal-unavailable state above must
still hold independently. See
[`docs/idd-helper-scripts.md`](../../docs/idd-helper-scripts.md#provider-outage-declaration-helper).

### Both clocks re-anchor on every push (`#2338`)

`advisoryWait.convergenceDeadline` (the maintainer-waiver escape hatch
above) and `advisoryWait.terminalWindow` (the terminal contract's
clock) measure differently — the deadline from when GitHub first
recorded the new HEAD commit, the window from the
earliest trusted, active-claim-bound, agent-bound, current-HEAD
`advisory-wait-recovery:` marker's GitHub `created_at` — but both are
scoped to the current HEAD, so a push to a new HEAD replaces both
anchors rather than resetting a clock that keeps running: the deadline
re-anchors on when GitHub first recorded it, and the terminal window
goes fully unanchored — no elapsed time at all — until a fresh
current-HEAD recovery marker is posted. Waiting out either clock is
therefore only a viable strategy once the diff has converged — no
further pushes expected, independent of whether review itself has
converged (the terminal-unavailable path exists precisely because it
may never converge) — see roadmap `#2318` (`#2325`: this repository's
`PT9H` override restarted four times across seven rounds).
