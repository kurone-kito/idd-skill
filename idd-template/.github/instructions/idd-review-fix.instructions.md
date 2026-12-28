# IDD — Review Fix Phase (E9–E15)

Read this file after `idd-review-triage.instructions.md` (E8) finds
Accepted PATH A items. Covers implementing fixes, validating, pushing,
replying to reviewers, and waiting for CI — including E14's GitHub
Copilot advisory-review step, which follows even when another local
agent drives the workflow, since it depends on GitHub review state, not
the local CLI. E14's timing defaults live in
[IDD policy constants](../../docs/policy-constants.md).

Apply the
[shared claim revalidation gate](idd-overview-core.instructions.md#claim-revalidation-gate)
before E9, before filing the E10 follow-up and posting its defer replies,
the E12 push, and each E13/E14/E15 GitHub side effect (reply, resolve,
reviewer request, hold comment, or digest update).

## E9 — Fix accepted issues

Fix all Accepted PATH A items from ReviewItems_snapshot (cold:
`idd-review-snapshot.instructions.md`'s Cold-start section). Run
**fix-validate**. Commit fixes atomically — one logical change per
commit.

**Within-round batching.** All of this round's Accepted PATH A fixes
travel as their own atomic commits, but push together in a single push
at E12 — do not push after each individual fix. See E12 for the push
step and the bounded cross-round allowance.

These fix-side rules cut the advisory-review round count (complementing
E5's "Verify before accept" rule):

- **Fix the whole class, not just the flagged line.** When an Accepted
  finding names a pattern (command, code span, hard-coded value, or link
  or anchor form), search every file the PR changes for it and fix each
  instance of that defect in the same push. Never sweep unchanged files;
  list them in PR body follow-ups. A swept item's E13 explanation names
  the pattern and the count of others fixed (`0` needs the pattern
  named).
- **Verify any claim a fix adds.** Check any new precision (a name,
  value, path, or described behavior) against the actual implementation
  before committing.
- **Already fixed via batching.** A PATH A item Accepted (E4/E5) may
  already be folded into a prior E12 push — confirm the commit
  addresses it, applying the same file-path-touch check as
  `idd-review-snapshot.instructions.md`'s Cold-start edge case 1, and
  let E13 cite that SHA, without duplicating the fix.

## E10 — Validate fixes with critique pass

**Standard-profile skip.** Before the batch's first pass and delegate resolution,
check `critiqueLoop.e10SkipOnAdvisoryConvergence` and the
[E10 entry condition in policy constants](../../docs/policy-constants.md)
(opt-in, policy, advisory batch, E1 head, warm E9, exact convergence). On match,
do not resolve/run the delegate
or run per-agent critique; no vacuous-result hold or
batch/`critiqueLoop.e10MaxPasses`/`e10-recurrence` passes-file count. Continue
to E11; add its record sentence before `Triage:` and the reply-identity stamp
to each E13 `**Accepted**` reply. Check once per batch; after a pass, continue
as today.

Run a critique pass to verify that the fixes in E9 address the root
causes and are correct (see `idd-overview-appendix.instructions.md` for per-agent
implementation). As at C1, if possible, a per-agent subagent's brief
names a parent-created scratch directory and quotes rule 3 of
`docs/idd-workflow.md`'s "Critique pass invocation" section: "the
subagent uses only that directory and creates none"; run that section's
post-round scratch check after each such pass.
The distributed defaults for the E10 guardrails are
listed in `docs/policy-constants.md`. Keep an E10 pass count for the
current E9 fix batch.

A repository may also configure `critiqueLoop.delegate` to point this
pass at a different reviewer instead of the per-agent mechanism, using
the same resolution chain, `mode` semantics, and helper resolution
(`idd-critique-delegate`) C1 (`idd-work.instructions.md`) already
defines. `critiqueLoop.telemetryHook`
remains C1-only and is never consulted here. Delegate findings enter
this pass the way `mode`
governs at C1 — see `docs/idd-workflow.md`'s "Critique pass invocation"
section for the full table — replacing or joining the per-agent
mechanism; never assume they are unconditionally added on top of it.
Treat a delegate that, under `on-success` or `never`, leaves no
readable findings list as a **hold**, not a clean "zero issues,
proceed to E11" round: apply the shared Hold / suspend rules
(`idd-overview-appendix.instructions.md`) instead of advancing.

Ask the pass for evidence with each finding; an empty list is a correct
result. Reject a finding that names no evidence (as C3 in
`idd-work.instructions.md` defines it) unless a quick check reproduces
it; a rejected finding is not an unresolved finding.

If the critique pass leaves additional Accepted findings, first check the
per-issue cap below. If the cap applies, take its close-out route instead of
fixing. Otherwise fix them, run **fix-validate**, commit atomically, and run
E10 again while the findings are converging.

Convergence guardrails:

- "Meaningful progress" means a pass's Accepted findings are not all
  among the prior pass's (compared by the E5 fingerprint), or it narrows
  a remaining finding's root cause/scope so far that its `construct`
  changes. Removing some findings while the rest recur is not progress,
  and reworded duplicates do not count. A pass whose Accepted findings
  are all Low does not count as progress through the narrowing prong
  alone.
- If the same Accepted findings recur for
  `critiqueLoop.e10NoProgressHoldAfter` consecutive E10 passes (default
  `3`) without progress, stop the auto-loop: post a hold comment
  summarizing the repeated findings and attempted fixes, and wait for a
  maintainer decision. This hold stands unless the
  [needs-decision route] applies.
- **Count it, do not judge it.** When the per-issue cap below does not
  apply, append each pass's E5 records (`file`, `rule`, `construct`,
  the E4 tier as `severity`, `disposition`) to one passes file per
  issue, kept across E9 batches in the session scratch directory, and
  run the `e10-recurrence` helper
  ([reference](../../docs/idd-helper-scripts.md#e10-same-family-recurrence-kurone-kitoidd-skill4129)).
  The chain counts its first pass, and each later pass whose non-empty
  fingerprint set is a subset of the prior one's extends it. `e11` →
  E11; `continue` → fix and rerun; `hold` (a recurring Medium or High
  family) → the hold above, posting its `holdText`; `defer` (only Low
  families recur) → once no High or Medium Accepted finding is open and
  **fix-validate** has passed on the current HEAD, the per-issue cap's
  close-out route below for those families (until then, fix the open
  ones and rerun), with `e10NoProgressHoldAfter` as the clause, also an
  explicit exception to the Defer rule's exclusion of an Accepted item
  mid-fix. An invalid record exits non-zero; fix it and rerun. If the
  passes file is lost or the helper cannot run, judge by the bullets
  above.
- Do not use this stop condition to bypass serious issues: unresolved
  High/Medium findings remain blockers until fixed or explicitly
  redirected by a maintainer or deferred under the needs-decision route.
- If the critique pass leaves no Accepted finding, proceed to E11.

**No confidence exception.** For non-skipped batches, fix scope or
confidence never excuses skipping this pass — always run it before E11.
Pushed and skipped one? Disclose on the PR, name the round(s), run E10 on the
accumulated diff to a clean pass, then return to E1.

**E10 per-issue pass cap (the one exception to the paragraph above).** Count
every E10 pass on the issue across E9 batches; this count is separate from the
per-batch count above. Once `critiqueLoop.e10MaxPasses` passes have run
(distributed default `2`), no High or Medium Accepted finding is open, and
**fix-validate** has passed on the branch's current HEAD, stop the loop without
fixing the remaining Low Accepted findings, which take the defer disposition
below. File one follow-up issue (do not append) with one AC bullet per residual
Low, exactly one `Refs #<originating-issue>` line, and the defer-source marker
that E6 uses for `review-fix-loop-cutoff` (`idd-review-triage.instructions.md`);
the follow-up then takes issue-authoring's Stage 2 narrow auto-release, not the
Stage 1 hold. Re-run the claim revalidation gate
(`idd-overview-core.instructions.md`) immediately before filing. Each residual
Low finding then takes the defer disposition in
`idd-review-triage.instructions.md` (a `**Rejected**` reply that names the
follow-up issue, with `e10MaxPasses` as its clause), not an `Accepted — fixed`
reply, and is resolved as deferred. This is an explicit exception to that Defer
rule's exclusion of an Accepted item mid-fix. Then continue to E11. The cap
never applies while a High or Medium Accepted finding is open. If the count
cannot be established, the cap is not reached.

**Round-count heuristic for genuinely-new findings (Tier 1).** The no-progress
guard covers repeats, not distinct findings. After roughly 3-4
consecutive rounds find new issues in one area, look for a shared root
cause and whether one structural fix will converge faster. Once fixed, only
speculation requiring no change or decision is PATH B; actionable findings
stay PATH A under E4, even if non-blocking.

**Second escalation tier (Tier 2; heuristic, not a hard rule): when the
structural fix itself doesn't converge** (new same-area findings keep
arriving). The natural default — a second,
more elaborate structural redesign — tends to cost more rounds, not
fewer, since the same race or defect class often regenerates at each
added layer of recovery machinery. Prefer removing or substantially
simplifying the fragile mechanism instead — replacing an
automatic-recovery path with a simpler fail-closed behavior plus
actionable manual-recovery guidance, rather than a second redesign —
**but only once confirmed safe**: before removing or simplifying away
any part of the mechanism's behavior, check the issue's acceptance
criteria and any established external contract for whether that
behavior was actually required; if so, stop for a maintainer decision
instead of dropping it to converge review. That stop stands unless the
[needs-decision route] applies. See
[the rationale example](../../docs/idd-design-rationale.md#review-fix-escalation-examples).

**Third escalation tier (heuristic, not a hard rule): open-ended
correctness-domain findings against an external spec.** A different
shape from both tiers above: each new finding is a genuine, distinct
gap in the feature's own coverage of an open-ended external
correctness domain (a document/markup grammar, a protocol, a wire
format), not a symptom of one internal mechanism -- so neither "one
structural fix" (Tier 1) nor "simplify/remove the mechanism" (Tier 2)
is available, because the mechanism's correctness against that domain
**is** the acceptance criterion itself. Reaching "stop for a
maintainer decision" here does not depend on Tier 2's
mechanism-simplification precondition, since there is no mechanism
safe to remove: once several rounds each keep surfacing a genuinely
new, in-scope spec-coverage gap rather than repeating one, list each
outstanding gap with its evidence, and the round count, in a hold
comment and stop for a maintainer decision. That stop stands unless the
[needs-decision route] applies. Once a maintainer decision
accepts the residual gaps as a known limitation, record the decision
and close out the
finding the same way this workflow already disposes of any review
item or resolves any hold (`idd-review-triage.instructions.md`,
`idd-overview-appendix.instructions.md`), and file any follow-up
through `idd-review-triage.instructions.md`'s E6 follow-up-issue rule,
rather than continuing rounds indefinitely. See [the rationale example](../../docs/idd-design-rationale.md#review-fix-escalation-examples).

## E11 — Sync with {development-branch} before every push

Read PR base with `gh pr view {pr-number} --json baseRefName --jq .baseRefName`;
on failure, report and hold. A mismatch uses D3's wrong-base hold; do not
merge or push.

Fetch with the exact refspec:

```sh
git fetch origin +refs/heads/{development-branch}:refs/remotes/origin/{development-branch}
```

After fetching, capture the target once as `target_sha` per the [E11 helper](../../docs/idd-helper-scripts.md).
Fetch/capture/comparison errors report and hold.
Compare `HEAD` with `"$target_sha"` per the helper.
If equal, the branch is current: do not merge and continue to E12.
If behind, follow the E11 helper for its probe, wrapper-signed merge, and
conflict or failure handling. Never re-fetch/re-resolve; unknown outcomes
report and hold without merge or push.

- **No conflict:** wrapper-signed merge with `"$target_sha"`; no confirmation,
  even with open threads.
- **Conflict:** follow the
  [wrapper](../../docs/idd-helper-scripts.md#signed-commit-merge-wrapper-shared-git-procedure)
  to confirm and resolve. Continue after a clean resolution; otherwise
  abort, report, and hold without pushing.
- **Merge failure:** a failed or timed-out signed merge follows the wrapper
  to the next "Commit signing" tier (configured, fallback, unsigned); if
  unsigned fails, run `git merge --abort`, report, and hold.

On failure or hold, follow shared Hold / suspend rules; do not push.
Otherwise, continue to E12.

## E12 — Lint, test, push

Run **post-fix-validate**.

**Validate.** Judge the run by its own exit status — see
[Project commands](idd-overview-core.instructions.md#project-commands).

**Budget breach.** When a change leaves a `bundleBudgets` entry above
98% of its `limitBytes`, settle it in this order before anyone is
asked:

1. Move each obligation the change removes into `docs/idd-helper-scripts.md`
   in the same change; a bare link is not a move. Skip for lite files.
   Do not trim shared, terminology-sensitive text.
2. If the bundle is still above 98%, read its base utilization (its
   total over `limitBytes` at the base ref):
   - If its base utilization was below 95%, raise the limit to about
     10% above the new total and add the PR-description callout. No
     question is asked.
   - If its base utilization was at or above 95%, stop and ask once
     (shared Hold / suspend rules). Give the bundle name, its
     utilization at the base ref, its bytes after step 1, and the
     proposed limit with about 10% headroom. Never commit the raise.

For a per-file cap, apply step 1. If the file is still above its cap
(`phaseLimitBytes`, or `alwaysLoadedLimitBytes` for an always-loaded
file), stop and ask once. Never raise a per-file cap.

Under `reviewPolicy: quiet-window`, skip the first-push secondary hold.

**First-push secondary hold (optional, standard profile).** Apply this only when
`advisoryWait.firstFixPushSecondaryWait` is set in `.github/idd/config.json`,
and only to the first E12 push of a head. Without the setting, do not wait for
any secondary bot before this push. With it, capture the PR head before the
first poll with `gh pr view {pr-number} --json headRefOid --jq .headRefOid` into
`PR_HEAD_SHA`, and start the duration when this push is otherwise ready (after
post-fix-validate, before the claim revalidation gate). The secondary bots are
the set that `secondaryQuietWindow` covers: `advisoryBotLogins` and
`advisoryWait.secondaryBotLogin`, minus both identities of the primary bot, or,
when no `advisoryBotLogins` resolves, the distributed bots `coderabbitai[bot]`
and `chatgpt-codex-connector[bot]`. An empty set holds for the full duration.
Every `advisoryWait.pollInterval`, under the E15 wake-up rule, re-read the PR
head, and if it differs from `PR_HEAD_SHA`, stop folding and return to E1 before
any push, as the E15 loop does. Otherwise read the PR reviews with `gh api
--paginate repos/{owner}/{repo}/pulls/{pr-number}/reviews`, and wait until each
secondary bot has a review whose `commit_id` equals `PR_HEAD_SHA`, or until the
duration elapses, whichever comes first. A review with no inline comments (none
in `gh api --paginate repos/{owner}/{repo}/pulls/{pr-number}/comments` whose
`pull_request_review_id` equals that review's `id`) ends that bot's wait and
adds nothing. Fold in only the inline findings that pass the bounded cross-round
rules below. A finding that fails them stays for E1 after the push, as usual,
and body-only findings are not folded here. A fold-in during the hold starts the
10-minute bound from its first accumulated commit. When that bound runs out, or
when the 3-commit cap is reached, folding stops, the hold ends at once, and the
push goes out with what has accumulated. Before each fold-in commit, and again
before the push, run the claim revalidation gate with its cwd-versus-claim
check, because each commit is a local mutation; the polls change nothing locally
and need no gate. When the setting is absent, this paragraph does not apply and
E12 is unchanged.

Then push the feature branch. With helper runtime, inspect and commit
any validation or formatter output first, then push through
`claimed-push` as D2 does. Under `instructions-only`, follow the E12
fallback in `docs/idd-helper-scripts.md`. Files touched only in E11
don't widen E12's fold-in scope.

**Bounded cross-round batching allowance.** A small number of review
comments can arrive before this push that fall outside this round's
scope and haven't gone through triage yet. Fold them into this same
pending push — each its own atomic commit — instead of starting a
fresh round per arrival, but only when **all** hold:

- Every comment since the last push is by primary advisory logins (`copilot` or
  `copilot-pull-request-reviewer*` via `isCopilotReviewerLogin`),
  `advisoryBotLogins`, or configured `advisoryWait.secondaryBotLogin`,
  regardless of PATH.
- Each comment is a small, confirmable fix whose claim was checked
  against live evidence (linter run, actual file/runtime behavior)
  before folding it in — the same **verify-before-accept discipline** E5
  codifies for PATH B (#814), applied to bot-sourced PATH A. Never fold
  in a bot-asserted-only finding.
- The resulting commit touches only files this round's pending fixes
  already touch, and re-runs **post-fix-validate** first (E12's own run
  already happened and misses a later fold-in).
- No CI-wait poll (E15) is currently in flight for this branch.

**Bound**: at most 3 additional commits, or 10 minutes since the first
accumulated commit — whichever comes first.

**Ends accumulation immediately** (push whatever has accumulated): a
PATH A item from a **human or CODEOWNER** arrives (bot-sourced alone
does not); any item requests a substantive code/logic change; any item
falls outside the touched-file scope; or either bound is reached.

**Non-goals**: no E15 delay or PATH/triage change; E14 re-review,
watermark invalidation, and E6 replies stay unchanged.

A cross-round commit invalidates E11; repeat it before pushing, then rerun
post-fix-validate if it merged.

**PR body sync.** If this round's fix changes a claim the PR body
makes (round count, a documented residual limitation, a scope
statement — wherever in the body it appears), re-run the claim
revalidation gate immediately before this edit — it is a separate
mutation after the already-gated push — then fetch the current full
body, edit only that claim in the fetched copy, and post the full
result back (`gh pr edit {pr-number} --body-file <path>` replaces the
whole body, so never pass a partial file, which would drop the
closing-keyword line and other sections). After posting, repeat
D3.5's closing-set check (step 6) to confirm `closingIssuesReferences`
still matches the deliberate set exactly — edited prose can introduce
a stray keyword-adjacent reference.

## E13 — Reply to feedback

For each Accepted PATH A item whose source is reviewer feedback (review
thread, review body, or regular comment): reply describing which commits
fixed it and how.

Start every reply with one of these prefixes so that disposition is
unambiguous:

- `**Accepted** — fixed in {commit-sha or comma-separated list}: {brief explanation}`
  Citing a commit that did not fix this item in the current round
  requires it to already pass the file-path-touch check E9 applies
  (`idd-review-snapshot.instructions.md`'s Cold-start edge case 1).
  After that visible prefix, include the
  reply-identity stamp exactly as
  `idd-review-triage.instructions.md`'s E6 defines it
  (`<!-- {markerPrefix}-review-reply -->`) — same stamp mechanics and
  constraints, applied here to the `**Accepted**`-only prefix this
  phase posts.
  `**Accepted**` settles the item: if part of it still needs a maintainer,
  follow E6's partly settled rule instead.

- With `triageRecord` on, the reply also carries the E5 `Triage:` line
  before the stamp: pass the E5 triage flags to `resolve-review-thread`
  (drop `--advisory-converged`; the head changed), or write the line
  yourself for a regular comment. Dry-run the reply first. Pass
  `--override` only when the fresh line says `verdict defer`: if E5 said
  `verdict keep` and the line now says `verdict defer` (the step moved),
  add `--override "verdict keep at E5"`. When the fresh verdict is `keep`,
  omit any override from E5, because the helper refuses `--override` unless
  the verdict is `defer`.

- **Review threads**: after posting your reply, **immediately resolve
  the thread**, using the same resolve-review-thread mechanism as
  `idd-review-triage.instructions.md`'s E6 (profile-selected helper
  command, reply-before-resolve, manual REST + GraphQL
  `resolveReviewThread` fallback). Resolution means "agent acted", not
  "reviewer agreed" — a disagreeing reviewer can reopen the thread,
  re-surfacing it in the next E1 pass.
- **Regular comments**: reply only; do not resolve.
- **Persistent non-review notices**: a non-review notice already
  dispositioned `**Rejected** — {bot} did not review HEAD …` in a prior
  pass **carries that rejection forward** across this push — do not
  re-post it just because `updatedAt` bumped or the bot re-posted the
  same summary (see the E6 non-review-notice rule). Only a notice the
  bot replaces with an actual completed review needs a fresh
  disposition.
- **Advisory courtesy acks**: do not re-disposition a courtesy bot ack.

After E13 replies and resolutions are complete, upsert the PR live
status digest before E14 if the next route is still review-fix or CI
wait: `Phase` to `E13 feedback replied`, `Open blockers` to any
remaining reviewer/advisory/CI wait, `Next action` to E14 or E15, and
`Authoritative by` to the accepted replies, resolved threads, current
HEAD, and verified claim. Since E15 returns to E1 after CI, this edit
is safe and does not bypass the next E1 snapshot.

## E14 — Re-review request

Under `reviewPolicy: quiet-window`, keep only the **Human reviewers**
and `deferAfterRounds` paragraphs and skip the rest of this section (the
advisory-bot paragraphs, steps 1-5, the polling loop). Request reviews per
[requesting reviews](../../docs/idd-review-policy-profiles.md#requesting-reviews),
then go to E15; F2 does the wait.

**Human reviewers**: request a re-review from each reviewer whose
latest state is `CHANGES_REQUESTED` once their items are all addressed:

```sh
gh pr edit {pr-number} --add-reviewer {reviewer-login}
```

For an **advisory bot**, try the add-reviewer command with the bot's
**login** first — on some `gh` versions the GraphQL mutation fails a
bot login outright (`Could not resolve user with login '{login}'
(requestReviewsByLogin)`); if registration evidence is absent, use REST
`requested_reviewers` with the bot's real account login (REST also
silently no-ops on a **display name**). See **Primary advisory bot**
below for the exact login each path needs.

**Primary advisory bot** (default Copilot; also invoked directly by
`idd-review-triage.instructions.md`'s **Zero-Accepted-PATH-A advisory
re-review gate**, reusing steps 1-4 and the polling loop below with its
own on-success target instead of E15): after every push, unless the head is
settled by the low-risk tier: the convergence verdict's lowRiskTier.tier is
"low-risk", AND the helper outcome is SATISFIED, AND copilotPending is false, AND
sameHeadMarkerPresent is false, request a re-review from the configured
primary advisory bot (`advisoryWait.primaryBotLogin`, default Copilot) if it
hasn't reviewed current HEAD SHA (a settled head takes step 2's `SATISFIED`
branch) — subject to the re-review request cap (`REQUEST_CAP` /
`advisoryWait.requestCap`, default 30; a process
limit, not GitHub-enforced).

Substitute `{primary-advisory-bot}` below with that bare login (default
`copilot` → `@copilot`); the AW helpers keep `COPILOT_PENDING`/
`LAST_COPILOT_COMMIT` field names regardless of the configured bot. The
REST fallback needs `{primary-advisory-bot-rest-login}`:
`copilot-pull-request-reviewer[bot]` for the default, or
`{primary-advisory-bot}` itself for a non-default bot (already a real
login).

At or above `critiqueLoop.deferAfterRounds` (the PR's Copilot review
count; under `quiet-window`, its counted reviews), a confirmed PATH A Low
finding whose change is wording or
formatting only, changing no behavior (the `very-low` class), is not
accepted when neither adopt-now clause (a) nor (b) holds: it is
disposed `Reject (defer)` in the Defer reply form, with clause
`round <round>/<threshold>`, and bundled into the pass's one follow-up.
Where clause (a) or (b) holds, the finding stays adopt-now. This
overrides adopt-now clause (d) in `idd-review-triage.instructions.md`.
The round-count step runs after the helper verdict and defers an item
even when the verdict is `keep` with `blocked adopt-now`.
Factual and correctness findings are not covered by this rule and keep
their existing handling; adopt-now clause (c) already covers a defect in
instruction text that changes what an agent does. PATH B, scope-fenced,
mid-fix, CODEOWNER, and required-reviewer items stay outside this rule.
A false finding is Rejected on its merits.

1. Fetch `PR_HEAD_SHA`:

   ```sh
   PR_HEAD_SHA=$(gh pr view {pr-number} --json headRefOid --jq '.headRefOid')
   ```

2. Run **AW1** using the profile-selected command from
   `docs/idd-helper-scripts.md` with `--pr`, `--claim-id`, `--agent-id`,
   and `--trusted-marker-logins`. **SATISFIED** → E14 advisory-bot
   processing is done; proceed to E15. **DISPOSITION_NEEDED** (#4070) →
   not satisfied: answer each uncovered cited item (E6 of
   `idd-review-triage.instructions.md`), or for an unreadable same-head
   review post a trusted review-ack for HEAD; then rerun AW1. Do not
   request Copilot or go to E15.
3. Run **AW2** to fetch markers.
4. Apply the **AW3** decision table:
   - **SATISFIED**, `COPILOT_PENDING` `"false"`, `COPILOT_PENDING_COVERS_HEAD`
     `"false"` (settled by elapsed time alone, never proven the request
     reached Copilot — `#2327`): consult **`AW3-S`**'s `staleRequestRecovery`
     first. `"attempt"` runs its bounded cycle (non-pending entry: skip
     **Remove**, start at **Request**; a proven failure-to-register
     completes the cycle per the entry's inverted step 4/5 disposition),
     then apply step 5, proceed to E15 either way (accumulates
     recovery-cycle evidence toward `COPILOT_UNAVAILABLE`; `outcome`
     itself is unaffected). `"cap-exhausted"` honors
     `advisoryWait.capExhaustedRoute` exactly like the ordinary
     `CAP_EXHAUSTED` row below, including its step-5 supplement
     (`#2327` follow-up: cycle exhaustion from this entry must not
     silently bypass a configured hold policy). `"not-applicable"` →
     apply step 5, proceed to E15 unchanged.
   - **SATISFIED** (otherwise) → apply step 5, proceed to E15.
   - **HOLD** → post the hold comment from **AW4** and stop.
   - **RECOVERY_NEEDED** (`COPILOT_PENDING` `"true"`, no same-head
     marker): post the recovery marker from **AW3-R**; do not
     re-request.
   - **CAP_EXHAUSTED** (`REQUEST_MARKER_COUNT` ≥ `REQUEST_CAP`, no
     same-head marker): apply step 5 regardless of route. Then, if
     `CAP_EXHAUSTED_ROUTE` is `hold`, post the hold from **AW4** and
     stop; otherwise (`phase-specific`, default) skip the wait,
     proceed to E15.
   - **REQUEST_NEEDED**, `COPILOT_PENDING` `"false"`: request via
     add-reviewer/REST. Snapshot event/node before mutation; post only
     with a newer event after HEAD or a fresh node absent from that
     snapshot. Exit status is not evidence (issue `#3500`).
     See the [registration fallback](../../docs/idd-advisory-wait-shell-fallback.md#registration-proven-review-request);
     if absent, stop/ask; status `3` returns to E1, and primary `1`/`2`
     are unproven/unreadable (only secondary `1`/`2` are non-gating).

     `advisory-wait: {agent-id} {PR_HEAD_SHA} {ISO8601-requested-at}`
   - **REQUEST_NEEDED**, `COPILOT_PENDING` `"true"` (unproven coverage —
     PR #1562): consult **`AW3-S`**'s `staleRequestRecovery` first —
     `"attempt"` runs its bounded remove/re-request/verify/mark cycle
     (independently capped, never the plain marker or `REQUEST_CAP`);
     `"cap-exhausted"` handles like **CAP_EXHAUSTED** above (no
     remove/re-request, no step 5 — `outcome` here stays
     `REQUEST_NEEDED`); `"not-applicable"` falls through to the
     polling loop unchanged (a same-head marker already anchors HEAD).
   - **WAIT**, or after a **REQUEST_NEEDED** / **RECOVERY_NEEDED** /
     **AW3-S** marker posts: enter the active polling loop below.
5. **Secondary advisory bot(s) (optional, non-gating), called from
   every `apply step 5` reference in this file.**
   `advisoryWait.secondaryBotLogin` accepts one login or a list; request
   **every** login the helper's `secondaryRequestLogins` reports (shell
   fallback: every configured login not yet requested this HEAD). Use the
   guarded procedure per login, replacing primary placeholders and
   `BOT_REST_LOGIN`/bare form, with REST type selecting `botIds`/`userIds`;
   `1`/`2` record/skip, `3` stops. No primary marker.
   Each review is ordinary
   advisory input, picked up by E1 if it lands before merge; skipped
   when unconfigured. Never poll or wait for a secondary bot's review
   here, at E1, or at E2. Your primary bot is
   `advisoryWait.primaryBotLogin` (default Copilot); every other advisory
   bot, such as `chatgpt-codex-connector[bot]`, is secondary. Only F2's
   `secondary-quiet-window` blocker (`idd-pre-merge.instructions.md`)
   waits, as a rescue for late arrivals and never as a wait for a review,
   except the E12 hold above when its setting is present; it folds across
   every configured secondary login.

Unanswered advisory items block merge until each one is dispositioned,
unless the gate settles it without a disposition, as it does for a
CodeRabbit no-actionable-comments summary while no known-bot review
thread is unresolved. Which comments and findings the gate reads, and
which it does not, is in [advisory-item scope](../../docs/idd-helper-scripts.md#advisory-item-scope).

Whenever E14 posts a request/recovery marker or hold comment, update
the digest: the marker/hold as `Authoritative by`, the advisory
wait/hold reason as `Open blockers`, and polling/E15/maintainer action
as `Next action`.

**Active polling loop** (when `COPILOT_PENDING` is `"true"`, when
`COPILOT_PENDING_GRAPHQL_ONLY` is `"true"` with a same-head marker, or
right after posting a **REQUEST_NEEDED**/**RECOVERY_NEEDED** marker above):

Do not post a new marker if a same-head one already exists — reuse the
**earliest** `createdAt` among same-head markers (the clock starts at
the first request, not the last).

Take an E1-scope activity snapshot (excluding trusted markers) and
record highest `updatedAt` as **polling watermark** — never post it as a
`review-watermark`. If a deferred baseline is older, return E1; otherwise
use this maximum. If empty, use latest trusted same-claim watermark
`createdAt`, then deferred E1 baseline, then latest trusted same-claim
`review-baseline` `createdAt`; otherwise E1.

Poll every `POLL_INTERVAL_MINUTES` minutes:

1. Re-fetch `PR_HEAD_SHA`

   ```sh
   CURRENT_HEAD=$(gh pr view {pr-number} --json headRefOid --jq '.headRefOid')
   ```

   — if it changed, return to E1.
2. Re-read threads/bodies/comments (excluding trusted operational
   markers only — untrusted marker-shaped comments remain activity). Any
   `updatedAt` newer than the polling watermark → return to E1
   immediately.
3. Run **AW1**/**AW2** (refresh `COPILOT_PENDING`, `LAST_COPILOT_COMMIT`,
   `EARLIEST_SAME_HEAD_AT`; shell fallback adds
   `COPILOT_PENDING_GRAPHQL_ONLY`; apply **AW5** if the latter is empty), then
   **AW3**: **SATISFIED** → apply step 4's same non-pending
   `staleRequestRecovery` consultation before exiting, then apply step
   5, proceed to E15; **HOLD** → post **AW4**/**AW5** hold and stop;
   **WAIT** → keep polling.

Note: "advisory" means the agent need not accept every suggestion — not
that it may skip a review it explicitly requested. Human
`CHANGES_REQUESTED` reviewers are not advisory; they stay under the
hold/escalation path above.

## E15 — Wait for CI

Schedule a wake, or background this wait only if the
topology-safety condition holds (confirmed to route completion back to
this turn); otherwise wait synchronously — see
[wake-up discipline](idd-ci.instructions.md#wake-up-discipline) for
the blocking commands and caveats; do not `run_in_background` this
wait absent the confirmed condition above.

Use `idd-ci.instructions.md` for the polling mechanics and timing. E15
reuses the same resolved `ciWait.runningTimeout`,
`ciWait.generationTimeout`, and `ciWait.rerunPolicy` values; omitted
keys preserve the distributed defaults. The outcome paths below are
authoritative and override the shared helper's generic outcomes for this
phase:

**While polling**: new review threads/comments → return to E1
immediately; otherwise, after CI resolves (any outcome), return to E1
before F — never skip triage.

- **On success** → return to `idd-review-snapshot.instructions.md` (E1)
- **On failure / code-caused**: fix, run **fix-validate**, commit
  atomically, then return to E11
- **On failure / infra-flaky or pre-existing** (also failing on
  `{development-branch}`, unrelated to this branch): apply
  `ciWait.rerunPolicy` (default `rerun-once`) — rerun once and resume
  polling if it authorizes the current rerun; otherwise, or if the
  failure persists after that
  rerun, post a hold comment documenting it and stop. A maintainer must
  resolve or bypass the failing check; never auto-continue or treat as
  passed without human confirmation. Phrase the resume condition per
  the invariant-first guidance in
  `idd-overview-appendix.instructions.md` (Hold / suspend).
- **On cancelled / timed_out / code-caused**: fix, run **fix-validate**,
  commit, return to E11
- **On cancelled / timed_out / infra**: apply `ciWait.rerunPolicy` —
  re-push/rerun only when it authorizes the current rerun; if the route
  recurs after that rerun, or the policy is `hold`, post a hold comment
  and stop (do not loop). On success after the rerun, **return to E1**.
- **On failure / `idd-advisory-convergence` alone, `pending: false` with
  outstanding review reasons** (see `idd-ci.instructions.md`
  §Interpretation): return to E1, not E11 — neither code-caused nor
  infra. **Unless** a maintainer has since posted a valid external-check
  waiver for this HEAD, in which case apply `ciWait.rerunPolicy` instead
  — the rerun is what makes the check reflect the waiver (see D4's
  identical carve-out and `idd-pre-merge.instructions.md`'s External-check
  waivers).

When E15 stops on a CI hold, re-validate the claim, then update the
digest with `Phase: E15 hold`, the failing/missing checks in
`Open blockers`, and the maintainer/rerun expectation in `Next action`.
On CI success, do not edit the digest before returning to E1 — let the
next E1/F pass refresh review currency first.

[needs-decision route]: ../../docs/idd-review-policy-profiles.md#needs-decision-deferral
