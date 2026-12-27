# IDD — Merge Execution Phase (F3–F5)

Read after `idd-merge-handoff.instructions.md` routes the claim.
Covers executing the merge (F3), cleanup (F4), and F5.

See [IDD policy constants](../../docs/policy-constants.md).

Before any mutating action in F3, apply the
[shared claim revalidation gate](idd-overview-core.instructions.md#claim-revalidation-gate).
F3 apply follows [the livelock rule](idd-review-triage.instructions.md#merge-development-branch-livelock-under-fast-moving-development-branch).

## F3 — Merge

1. Confirm the claim is still yours: the **active claim** must still use
   your current `{claim-id}`. If it is missing, released, or held by a
   different `{claim-id}` (even under the same agent ID), the claim was
   lost — report and stop.
2. Defensive route check: re-read the repository's recorded merge
   policy (missing → `human_merge`). A string skips the object rule.
   Resolve an object per F2.5 step 2, taking the tier as it did in this
   session (never inferred), into F3's own enum; stop unless that enum
   equals `{f25-policy}`, which this resolution does not update (unset:
   stop). Any other value (unknown string, null, array, number,
   boolean), an unreadable source, or a failed resolution is an unknown
   policy. Then apply:
   - `fully_autonomous_merge`: continue.
   - `separate_merge_agent`: continue only when repository documentation
     explicitly records the **current session** as the designated
     merge-capable actor and the documented resume condition is
     satisfied; otherwise stop.
   - `human_merge` or unknown policy: stop.

   Each stop routes to `idd-merge-handoff.instructions.md`; F3 step 2
   posts no comment itself.
3. Immediately before executing the merge command, do one final live
   fetch using the **exact same activity-universe scope as E1 Step 1**
   (all review threads, review bodies, and regular PR comments,
   excluding trusted agent operational marker comments), and compare it
   against the F2 snapshot carried forward from
   `idd-pre-merge.instructions.md`. When helper runtime is enabled,
   prefer the documented merge-gate helper reference in
   [`docs/idd-helper-scripts.md`](../../docs/idd-helper-scripts.md#stable-helper-evidence-outputs)
   to collect the snapshot tuple and broader `pre-merge-readiness` JSON
   report. Both helpers remain read-only evidence collectors only: if
   execution fails, output is invalid JSON, required sections are
   missing, or live GitHub state disagrees with it, discard helper
   output and run the live fetch directly — the written gate rules
   remain canonical. Return to E1 if any of F2's Review-currency
   return-to-E1 triggers apply, substituting the carried F2-snapshot
   fields for F2's own stored watermark fields: `{f2-head-SHA}` for
   `{head-SHA}`, `{f2-max-activity-updatedAt}` for
   `{max-activity-updatedAt}`, `{f2-total-item-count}` for
   `{total-item-count}`, and `{f2-latest-ci-completed-at}` for
   `{latest-ci-completed-at}` — this final fetch is the live side of
   each comparison, as F2's own live snapshot was.

   The structural ack-only carve-out from F2 applies here verbatim
   (`ack-only-post-disposition`; see `idd-pre-merge.instructions.md`);
   all other triggers above are unaffected.

   From that same final fetch, compute `F3_UNRESOLVED_ACTIONABLE_COUNT`
   using the exact F2 unresolved-thread rule and exceptions
   (non-awaiting-reviewer unresolved threads only; awaiting-reviewer
   classification must follow F2 verbatim, including AMD exclusion and
   conversation-resolution exception handling). If
   `F3_UNRESOLVED_ACTIONABLE_COUNT > 0`, stop and return to E1 — do not
   execute `gh pr merge` in this pass.

   If the carried F2 evidence includes helper-side
   `dispositionEvidence`, require `route == "proceed"` and
   `blockingCount == 0` before merge, except the F2 override when
   `soleCauseAckOnlyPostDisposition` is true. Any other missing item
   still returns to E1/E4. Use only the carried
   `pre-merge-readiness` `dispositionEvidence` shape here; E7 verifier
   fields (`passed`, `items[]`) are not merge-gate substitutes.

   Execute the merge immediately after this final fetch **and the claim
   re-validation and advisory state revalidation below**, with no other
   actions in between. Re-validate claim: re-read the issue and confirm
   the active claim still uses your current `{claim-id}` — if not, the
   claim was lost, report and stop.

   **Advisory state revalidation (blocking)**: under
   `reviewPolicy: quiet-window`, re-fetch the HEAD SHA below, then skip
   AW1-AW3 and run the `advisory-wait-state` command from
   [Quiet-Window Profile](../../docs/idd-review-policy-profiles.md#quiet-window-profile)
   instead (`helperRuntime` absent or its profile `instructions-only`: a
   fresh run of its
   [Helper-free procedure](../../docs/idd-review-policy-profiles.md#helper-free-procedure)):
   `SKIPPED`, `EARLY_EXIT`, or `QUIET_ELAPSED` permits the merge, and `WAIT`
   returns to F2. Otherwise, the AW1 check below
   is an instant state read, not itself a wait. If it escalates to a
   genuine wait, return to the F2 advisory bot wait check (backgrounds
   only if the topology-safety condition holds — confirmed to route
   completion back to this turn — otherwise waits synchronously): run the AW
   poll loop in the foreground, never via `run_in_background` absent the
   confirmed condition — see
   [idd-ci.instructions.md's Wake-up
   discipline](idd-ci.instructions.md#wake-up-discipline).
   Re-fetch the HEAD SHA:

   ```sh
   PR_HEAD_SHA_F3=$(gh pr view {pr-number} --json headRefOid --jq '.headRefOid')
   ```

   Use `PR_HEAD_SHA_F3` as `PR_HEAD_SHA`. Run **AW1**
   (`idd-advisory-wait.instructions.md`) with both current
   `--claim-id {claim-id}` and `--agent-id {agent-id}` arguments; F3
   already established the active claim, so neither argument may be
   omitted and the claimless path does not apply:
   - If any same-head review is not a v2 overview, has suppressed
     items, or holds a cited item: hold (AW4).
   - Before any result permits a merge, validate the claim-bound
     `staleRequestRecovery` object and its recognized `action` and
     `reason` as required by AW3-S. Route `attempt` through AW3-S and
     return to F2 without merging in this F3 pass; route
     `cap-exhausted` through AW4 and stop; only `not-applicable`
     continues through ordinary F3 outcome handling.
   - If **SATISFIED** (`LAST_COPILOT_COMMIT == PR_HEAD_SHA_F3`) and the
     recovery action above permits ordinary handling → proceed with the
     merge.
   - If `COPILOT_PENDING` is `"false"`, neither hold above applies, and
     the recovery action permits ordinary handling → proceed with the
     merge.
   - Otherwise, run **AW2/AW3** even if F2 already did. **SATISFIED** →
     merge; **HOLD/CAP_EXHAUSTED** → AW4 and stop; **RECOVERY_NEEDED** →
     AW3-R, then F2 without merging; **DISPOSITION_NEEDED** or
     **REQUEST_NEEDED** → E14 (refresh/request Copilot and mark the
     request); **WAIT** → F2, reusing the same-HEAD marker.

4. Merge the PR using a **merge commit**, binding to the validated SHA
   to prevent a race where a new push lands between the F3 freshness
   check and the merge itself.

   **Preferred path (helper runtime enabled)**: run the F3 merge helper
   documented in
   [`docs/idd-helper-scripts.md`](../../docs/idd-helper-scripts.md#merge-execution-f3).
   Pass `--closing-issues <n>,<m>` for a multi-issue close
   (forwarded to the collector). Global-only: pass `--global-only`
   (docs/global-only-profile.md). First run it in dry-run
   (no `--apply`) and confirm `ready: true` with
   an empty `blockers[]` — it wraps the read-only `pre-merge-readiness`
   gate and adds no new authority. Then re-run with `--apply`: when
   `ready`, it re-fetches the head SHA and re-validates the claim
   immediately before merging, fails closed (no merge) on head drift or
   lost claim, and runs the merge commit bound to the validated head
   (never squash/rebase). On a plain-merge failure it applies step
   5's solo-CODEOWNER `--admin` fallback decision itself (recorded in
   `adminFallbackUsed`) — the gate checklist and decision table below
   stay canonical: if the helper is unavailable, its output is invalid,
   or its evidence conflicts with live GitHub state, discard it and use
   the manual gate + merge steps in this section.

   **Gate checklist** — confirm every field before merging; all must
   hold, and any unmet or unknown field is a NO-GO (fail closed — stop,
   do not merge):

   - current HEAD SHA **equals** the carried F2-snapshot head
     (`{f2-head-SHA}`);
   - PR `baseRefName` (fresh `gh pr view {pr-number} --json baseRefName`)
     **equals** `{development-branch}` — catches a retarget after D3's
     one-time check; a mismatch is a wrong-base hold, not a merge;
   - review-currency route is `proceed`;
   - `F3_UNRESOLVED_ACTIONABLE_COUNT` is `0`;
   - advisory `f3Outcome` is `SATISFIED`, and the claim-bound
     `staleRequestRecovery` evidence has passed the AW3-S check above
     (under `quiet-window`, instead: `reviewWait.outcome` is `SKIPPED`,
     `EARLY_EXIT`, or `QUIET_ELAPSED`, and no `staleRequestRecovery`
     check applies);
     `f3Outcome` alone does not authorize a merge. A pending-window
     `SATISFIED` can keep `copilotPending` true and
     `LAST_COPILOT_COMMIT` off the head. **Manual-fallback
     equivalent** (helper unavailable or discarded): under `quiet-window`,
     with `helperRuntime` absent or its profile `instructions-only`, a fresh
     run of the
     [Helper-free procedure](../../docs/idd-review-policy-profiles.md#helper-free-procedure)
     is the `reviewWait` object; with any other `helperRuntime`, no
     `reviewWait` object (the helper failed, or its output lacks one) means
     stop and ask the operator (a delegated worker reports `held`); under
     any other review policy, the AW1/AW2/AW3 decision table
     (`idd-advisory-wait.instructions.md`), run in full for `PR_HEAD_SHA_F3`,
     returns `SATISFIED` — not merely any step 3
     branch that says "proceed with the merge";
   - no unwaived `copilot-terminal-unavailable` (never raised under
     `quiet-window`) in the helper's `blockers[]` — separate from
     `f3Outcome`, not a stricter
     sub-condition on it
     ([Terminal routing](idd-advisory-wait.instructions.md#terminal-routing-1570)).
     **Manual-fallback equivalent** (not under `quiet-window`, where that
     hold never applies): apply that Terminal routing
     section in full — satisfied only when its **Unwaived** hold does
     not apply to this HEAD; its waiver/declaration validity rules are
     not paraphrased here;
   - all required CI checks pass for the current head;
   - claim ownership still uses your `{claim-id}`;
   - D3.5 steps 6-7 and D3.7 (`idd-pr-submit.instructions.md`) have
     been re-run against `${PR_HEAD_SHA_F3}` (#2749) — covers commits
     that landed between F2 and this final gate, for example a
     required `{development-branch}` sync. `closing-set` (readiness)
     evidences steps 6-7 here; D3.7 stays local. Before running them,
     apply F2's sequence to `${PR_HEAD_SHA_F3}`. Run F2's shadow-path
     check against `${PR_HEAD_SHA_F3}`; any output or failure holds. Skip
     D3.5 steps 6-7 under the
     same non-default-`{development-branch}` exemption D3.5 itself
     carries. On a mismatch, fix it per D3.5/D3.7's own documented
     handling. Any fix here — whether or not it changes HEAD, since a
     PR-body edit alone (D3.7's remediation, or D3.5 step 6's) still
     counts — invalidates step 3's own **Re-validate claim** ("confirm
     the active claim still uses your current `{claim-id}`") and
     **Advisory state revalidation** (re-run AW1, escalating through
     AW2/AW3 as needed; under `quiet-window`, its quiet-window read)
     checks above; re-run both of those before
     merging. If the fix additionally amended or rebased a commit
     (changing HEAD),
     return to E1 instead of re-validating in place — F2's own
     snapshot is invalidated by a new HEAD. Otherwise repeat this field
     once; if it still fails, stop and do not merge.

   For the head-SHA field, use this **copy-paste-safe, fail-closed**
   check — both operands fully quoted, no glob, abort on mismatch —
   rather than re-deriving it ad hoc (a stray glob or unquoted operand
   can silently mis-gate this safety-sensitive step). `F2_HEAD_SHA` is
   the carried `{f2-head-SHA}`; `PR_HEAD_SHA_F3` is step 3's re-fetch:

   ```sh
   F2_HEAD_SHA="{f2-head-SHA}"   # the head recorded in the F2 snapshot
   if [ "$PR_HEAD_SHA_F3" != "$F2_HEAD_SHA" ]; then
     echo "F3 abort: head moved ${F2_HEAD_SHA} -> ${PR_HEAD_SHA_F3}" >&2
     exit 1  # do not merge — return to E1 per the freshness rules above
   fi
   ```

   Then merge, binding `--match-head-commit` to the **freshly validated**
   `${PR_HEAD_SHA_F3}` (never a stale, hardcoded, or unbound SHA), never
   squash or rebase:

   ```sh
   gh pr merge {pr-number} --merge --match-head-commit "${PR_HEAD_SHA_F3}"
   ```

   After the merge succeeds and claim ownership is re-validated, upsert
   the digest with `Phase: F3 merged`, `Open blockers: none`,
   `Next action: F4 cleanup then F5 discover`, and `Authoritative by`
   pointing to the merge commit and matched head SHA — not a merge
   gate, and must not happen before the successful merge command.
5. If merge fails:
   - `gh pr merge --merge` fails with "the base branch policy
     prohibits the merge" despite a passing Gate checklist and a
     configured pull-request-only bypass actor → that scoped bypass
     alone may not clear a solo-maintainer self-approval deadlock (see
     `docs/permissions.md`'s "Pull-request-only ruleset bypass"). Check
     `mergeGate.soloCodeownerAdminFallback` in `.github/idd/config.json`:
     - `"hold-and-report"` (opt-in) → keep the pre-#1521 behavior: do
       not retry the plain command or add `--admin`; post a hold
       comment with the GitHub error text and stop for a maintainer
       decision (kurone-kito/idd-skill#1493).
     - Anything else, including the key absent (distributed default
       `"auto-admin-retry"`) → retry exactly once with `--admin`, bound
       to the same validated head, only when every field in the
       [Solo-CODEOWNER `--admin` fallback field
       contract](../../docs/idd-helper-scripts.md#merge-execution-f3)
       holds: the Gate checklist (step 4) was fully green; the merge
       command's only reported failure is this exact GitHub error
       against a configured pull-request-only (or wider) bypass actor;
       and the report's `reviewerStates.codeownerSelfApproval` proves
       the PR author is the sole eligible codeowner (`status: "clear"`
       with a bypass-available `reason`, `prAuthorIsSoleEligibleCodeowner:
       true`, `codeownerEligibilityUnreadable: false`) — re-checked a
       second time immediately before the `--admin` call itself (real
       time passes between the plain merge's failure and the retry, and
       `--admin` bypasses the entire ruleset), with a fresh GitHub merge
       state of `mergeable: "MERGEABLE"` and `mergeStateStatus` settled
       to `"CLEAN"` or `"BEHIND"` required.
       `isSafeSoloCodeownerAdminMergeState` still refuses
       `mergeStateStatus: "BLOCKED"`. When the base ruleset does not
       require CODEOWNER review, the `status: "clear"` trigger does not
       match and a `BLOCKED` state is not by itself a CODEOWNER
       deadlock; the remaining escalation on **this topology** is a
       human `--admin` (or `hold-and-report`). Distributed
       `auto-admin-retry` is unchanged when `status: "clear"` with a
       bypass-available `reason`, `prAuthorIsSoleEligibleCodeowner:
       true`, and `codeownerEligibilityUnreadable: false` hold. See
       `docs/permissions.md` (kurone-kito/idd-skill#1663) for this
       repository's own dated observation.
       `idd-merge-execute.mjs --apply` applies it.

       ```sh
       gh pr merge {pr-number} --merge --match-head-commit "${PR_HEAD_SHA_F3}" --admin
       ```

       On success, continue the normal post-merge digest update
       as after a successful plain merge (step 4). If any
       condition above does not hold, or the `--admin` retry also
       fails, post a hold comment with the GitHub error text(s) and
       stop for a maintainer decision (kurone-kito/idd-skill#1493,
       #1494) — the same hold-and-report outcome as the opt-in tier.
   - Base branch updated or conflict → return to
     `idd-pre-merge.instructions.md` F1
   - CI condition no longer met → return to
     `idd-pr-submit.instructions.md` D4 (CI wait)
   - Review condition no longer met → return to
     `idd-review-snapshot.instructions.md` E1
   - Conversation resolution required and unresolved threads remain →
     for each: **(a)** new reviewer activity (not awaiting-reviewer) →
     return to E1; **(b)** awaiting-reviewer thread whose latest reply
     is from an IDD agent without `**Awaiting maintainer decision**` →
     resolve it directly, then **restart `idd-pre-merge.instructions.md`
     F2** (to re-run the final freshness fetch); **(c)**
     awaiting-reviewer thread whose latest reply is from the PR author
     (not IDD agent) → post a brief acknowledgement reply, resolve it
     directly, then **restart `idd-pre-merge.instructions.md` F2**;
     **(d)** thread with `**Awaiting maintainer decision**` reply →
     post a hold comment and stop. Cases **(b)**-**(c)** together are
     the **F3 awaiting-reviewer restart-F2 path** cited elsewhere.

   When a merge failure routes to F1, D4, E1, or a hold, update the
   digest after recording the failure evidence: `Phase` to
   `F3 blocked`, the GitHub merge error or unresolved-thread class in
   `Open blockers`, `Next action` to the routed phase or maintainer
   action. If the path instead resolves/acknowledges awaiting-reviewer
   threads and restarts F2, do not update the digest before
   restarting — that activity would invalidate the restart and force an
   E1 snapshot even though E1 intentionally has no actionable
   awaiting-reviewer item; let the restarted F2 pass record blockers if
   it finds one.

## F4 — Cleanup

**Bound provisional source** (F3's `provisionalRead.status` is `bound`, or
Resume's `evidence.provisional_work` is unconfirmed): never close it. Skip
step 1 and step 7's close for it. After step 2, run the provisional-decision
`work-completed` transition (dry run, then apply) with the merged PR URL and
the proven `PR_HEAD_SHA_F3`; continue to step 3 only once it is verified: the
completion record read back and the needs-decision label present. Otherwise
keep the claim and hold before cleanup and release. Never write the record by
hand or remove the label, and read an uncertain `unclaimed-by` back before
posting another
([details](../../docs/idd-resume-detail.md#provisional-source-finalization)).

1. **Non-default development branch**: if `{development-branch}` is not
   the repository's default branch, GitHub did not auto-close any issue
   on merge (see `idd-pr-submit.instructions.md` D3.5) — close each
   issue in D3's deliberate closing set (never a bound provisional
   source) explicitly, not only the
   claimed issue. Revalidate the active claim immediately before each
   `gh issue close`; if it no longer matches this session, stop before
   that close and every later F4 mutation. Then run
   `gh issue close {issue-number} --comment "Merged via #{pr-number}."`.

2. Re-validate claim; confirm the PR digest. If `human_merge` left
   none, retain the claim; step 7 repairs it after cleanup. Before step
   3, follow the [F4 Head Proof](../../docs/idd-resume-detail.md#f4-head-proof):
   reuse its trusted marker before reading a branch ref, and capture
   fresh proof values only when no reusable proof exists. Keep the
   proof through F4; do not use the digest as proof.

   The proof must exist before step 3 even with no cleanup candidates,
   because the step 3 gate runs only before a pass with candidates.
   Without a reusable proof, run the profile-selected marker command below
   (form in `docs/idd-helper-scripts.md`) as a dry run, and add `--apply`
   only on a `post` verdict. `proceed` continues, `hold` stops F4 under the
   hold rules, and `stop` ends quietly.

   ```sh
   node scripts/post-idd-marker.mjs --type f4-head-proof \
     --target issue <issue-number> --claim-id <claim-id> \
     --agent-id <agent-id> --worktree <issue-worktree-path>
   ```

3. Run merged-PR comment cleanup (must not run before F3 succeeds).
   Re-validate the active claim before each GitHub minimization
   mutation.

   **Step 3 gate.** The claimed `audit-pr-cleanup --apply` run below, with
   `--claim-issue` and `--claim-id`, is the step 3 gate (issue `#4369`).
   Before each pass with candidates it runs the F4 head-proof
   check, and on a `post` verdict it posts the proof. A clean dry run runs
   no gate, but step 2 still requires the proof. A claim-less run, such as
   the post-merge workflow, has no gate by decision, and F4 never uses
   `--skip-claim-check`.

   Apply the [Timing](../../docs/idd-comment-minimization.md#timing) and
   [Candidate Rules](../../docs/idd-comment-minimization.md#candidate-rules)
   to every candidate; skip anything those rules exclude.

   **Mandatory apply decision tree** — follow this sequence; no path
   may exit without a recorded reason when cleanup candidates exist. In
   the idd-skill source repository, run the profile-selected helper form
   from `docs/idd-helper-scripts.md` in dry-run mode first; in adopter
   repositories, the GraphQL fallback below serves claim-less runs only. A
   claimed F4 run without the helper scripts holds F4 instead.

   ```sh
   node scripts/audit-pr-cleanup.mjs --pr <pr-number> --dry-run --format table
   ```

   **In-flight cleanup-run wait (#2846)**: immediately before
   posting below (fresh each time, not cached from here — a run's
   status can change during dry-run/apply), check whether this PR's
   `post-merge-cleanup.yml` run is still in flight, waiting (bounded)
   for it to finish if so (skip if global-only: no such run) — see `docs/idd-comment-minimization.md`'s
   In-flight cleanup-run wait. Either way, continue to the rule below
   unchanged: it reads whatever that run may have posted and decides
   ownership from the marker's own recorded status.

   **Duplicate-success-record skip rule**: do not treat an earlier
   dry-run or apply-time read as the skip. Immediately before the
   actual POST — no other GitHub-mutating call in between — run this
   fresh re-check (mirrors `post-merge-cleanup.yml` including issue
   `#2213`; `bash`):

   ```sh
   TRUSTED_LOGINS=$(
     {
       jq -r '(.trustedMarkerActors // [])[]' .github/idd/config.json 2>/dev/null || true
       echo 'github-actions[bot]'
     } | tr '[:upper:]' '[:lower:]'
   )
   COMMENTS_FETCH_FAILED=0
   if ! COMMENTS_TSV=$(gh api --paginate \
     "repos/{owner}/{repo}/issues/<pr-number>/comments" \
     --jq '.[] | select(.body | startswith("<!-- idd-cleanup-evidence:")) | [.id, .user.login, (.body | split("\n")[0])] | @tsv'); then
     COMMENTS_FETCH_FAILED=1
   fi
   EXISTING_STATUS=""
   while IFS=$'\t' read -r candidate_id candidate_login candidate_marker_line; do
     [ -z "$candidate_id" ] && continue
     lower_login=$(printf '%s' "$candidate_login" | tr '[:upper:]' '[:lower:]')
     if printf '%s\n' "$TRUSTED_LOGINS" | grep -Fxq "$lower_login"; then
       EXISTING_STATUS=$(printf '%s' "$candidate_marker_line" \
         | sed -n 's/^<!-- idd-cleanup-evidence: \([^ ]*\) .*/\1/p')
     fi
   done <<< "$COMMENTS_TSV"
   THIS_RUN_STATUS="<this-run-status>"
   if [ "$COMMENTS_FETCH_FAILED" = "1" ]; then
     echo "RECHECK_RESULT=FETCH_FAILED"
   elif { [ "$EXISTING_STATUS" = "applied" ] || [ "$EXISTING_STATUS" = "clean" ]; } \
     && { [ "$THIS_RUN_STATUS" = "applied" ] || [ "$THIS_RUN_STATUS" = "clean" ]; }; then
     echo "RECHECK_RESULT=SKIP"
   else
     echo "RECHECK_RESULT=POST"
   fi
   ```

   Substitute `<pr-number>` and `<this-run-status>`. Guard the `gh api`
   assignment (`if ! …`) or a failed fetch reads as "no prior record".
   Do not POST from this print. Re-run at each evidence POST below and
   act on `RECHECK_RESULT`: `FETCH_FAILED` → post `recheck-failed`
   (never relabel the apply) per
   [docs/idd-comment-minimization.md](../../docs/idd-comment-minimization.md#re-check-fetch-failure-comment);
   `SKIP` → do not post; `POST` → that branch's evidence. Residual REST
   TOCTOU is accepted — see that same doc's server-side fallback
   section. SKIP requires the latest record **whose author is a
   trusted marker actor**. An untrusted commenter's marker-prefixed
   comment never counts as evidence.

   Evaluate the dry-run `status` field (this is a dry-run status; apply
   mode emits different values and is never invoked unless dry-run
   shows `needs-apply`):

   - **`clean`**: no candidates and no permission-blocked items.
     Proceed to step 4.

   - **`needs-apply`**: eligible candidates exist and the viewer can
     minimize them. Apply is mandatory. Re-validate the active claim,
     then run:

     ```sh
     node scripts/audit-pr-cleanup.mjs --pr <pr-number> --apply \
       --claim-issue <issue-number> --claim-id <claim-id> --format table
     ```

     After apply, record the outcome by the apply `status`. See
     `docs/idd-comment-minimization.md` for the exact formats:

     If the apply `status` is `applied` or `clean`: run the fresh
     re-check above **now** and act on `RECHECK_RESULT`. Proceed
     to step 4.

     The helper may retry a scan-and-minimize pass, bounded, when a
     rescan still reports candidates (read-after-write lag). Route by
     apply `status` even when `retryBoundExhausted: true`:
     `applied`/`clean` still post evidence (`retryAttempts` is
     informational); `incomplete`/`failed` still take the
     cleanup-failure path below.

     If `status` is `held`, head-proof gate (issue `#4369`) left the proof
     unsettled. Do not route to cleanup-failure, use `--skip-claim-check`,
     or try a manual remedy. Read each `holds` verdict; for `hold`, revalidate:

     ```sh
     node scripts/resume-claim-routing.mjs --issue {issue-number} \
       --assert --claim-id {claim-id} --agent-id {agent-id} \
       --nonce {nonce} --worktree <issue-worktree-path>
     ```

     Require `already_owned`. If it fails, end quietly. Otherwise post a
     hold note with each `code` and `nextAction`, then stop F4. For `stop`, post
     nothing and end quietly; neither route reaches step 4. See
     `idd-overview-appendix.instructions.md`.

     If the apply `status` is `failed`, `incomplete`, or
     `rescan-failed`: re-check, then post cleanup-failure (or
     `recheck-failed`) as above, including the
     `viewer-cannot-minimize` count when non-zero.
     `rescan-failed` means the confirming rescan itself errored after a
     mutation (already-applied work is preserved in the report but
     convergence was never confirmed) — note that distinction in the
     comment and re-run `--apply` to confirm convergence. Explicit
     evidence, not a merge gate — the merge already succeeded. Proceed
     to step 4.

   - **`permission-blocked`**: skipped items exist with
     `viewerCanMinimize: false` and no apply-eligible candidates found.
     Re-check, then post cleanup-permission-blocked (or
     `recheck-failed`) listing the blocked candidates and the count,
     then proceed to step 4.

   For the GraphQL fallback (helper unavailable; claim-less runs only): check
   `viewerCanMinimize` and `isMinimized` before minimizing; skip
   already-minimized comments and ones the viewer cannot minimize.
   Re-validate the active claim before each mutation. Before every
   evidence POST (success or permission-blocked), re-check and act on
   `RECHECK_RESULT`. If the viewer cannot minimize any detected
   candidates, post a cleanup-permission-blocked comment instead of
   exiting silently.

   See `docs/idd-comment-minimization.md` for the evidence comment
   format, cleanup-failure comment format, permission-blocked comment
   format, and fallback GraphQL commands.
4. Concurrent workers sharing one clone: serialize this fetch and
   step 5's `worktree remove` behind the
   [clone-scoped lock](../../docs/idd-helper-scripts.md#clone-scoped-lock).
   Steps 4 to 6 run through the removal helper, a dry run by default,
   with `--apply` to perform them. Run it from the **primary worktree**, in
   its profile-selected form from `docs/idd-helper-scripts.md`:

   ```sh
   node scripts/f4-worktree-branch-cleanup.mjs --issue <issue-number> \
     --claim-id <claim-id> --nonce <nonce> --agent-id <agent-id> \
     --worktree <absolute-issue-worktree-path> [--apply]
   ```

   The helper is the gate: step 4 has no separate gate command, and the
   helper refuses unless the proof gives `proceed`
   ([helper steps](../../docs/idd-helper-scripts.md#f4-worktree-and-branch-cleanup-steps-4-to-6)).
   The clone-scoped lock is taken only with `--apply`. The git commands
   below are the steps the helper runs, and the session does not run them
   by hand. If the helper runtime is unavailable, hold before step 4 and
   ask an authorized operator; do not run steps 4 to 6 by hand.

   From the **primary worktree** (elsewhere would fast-forward the wrong
   branch), switch to `{development-branch}`
   (the PR's
   validated target; see
   [B1 Worktree creation Step 2](idd-work.instructions.md#b1--create-worktree-with-branch))
   and fast-forward it:

   ```sh
   git fetch origin
   git switch {development-branch} || git switch -c {development-branch} --track origin/{development-branch} \
     && git -c merge.autoStash=false merge --ff-only origin/{development-branch}
   ```

   The switch falls back to a local tracking branch if the primary
   worktree has none yet (non-default `{development-branch}`: B1
   branches worktrees from origin). The `-c` override is always
   passed, even when `merge.autoStash` is already false, so a
   configured value cannot stash the dirty paths the hold below
   exists for.

   If the switch or fast-forward refuses over dirty primary-worktree
   paths, re-validate the claim, hold per
   [Hold / suspend](idd-overview-appendix.instructions.md#hold--suspend)
   as `primary-worktree-dirty` (the operator cleans those paths — never
   stash/discard them — then re-run step 4 through step 7), and
   stop before step 5 — primary-worktree state, so never remove the
   issue worktree because of it.

   Two more failures (stop before step 5; see
   [detail](../../docs/idd-helper-scripts.md#f4-branch-failure-routes)):

   - `already used by worktree` → hold as `development-branch-in-use`;
     name the path, don't touch it.
   - `Not possible to fast-forward, aborting.` → hold as
     `development-branch-diverged`; don't reset/rebase.

   Off-default `{development-branch}`: `git switch {default-branch}`
   once F4 completes/holds, for B1's checkout.
5. Run from the **primary worktree**, not one being removed. The
   helper runs the checks in this step and moves only a lone ignored
   `node_modules/` directory to the per-user state directory before
   removal. It preserves the tree intact and reports its destination;
   dry-run reports the path without creating or moving anything. Every
   apply verifies the state directory: POSIX directories must be
   owner-owned and restricted to mode `0700`; an owned direct root can
   be restricted, but a state-root symlink must already target a private
   directory. On POSIX, the source `node_modules/` must be owned by the current
   user; Windows requires a private ACL on the source before the move and on
   the state root and destination directories. Only missing parents are
   created, and the rename destination stays absent until the move.
   Dry-run changes no permissions. Every other dirty shape, populated
   submodule (`submodule-worktree`), or
   symlink (`symlink-path`) keeps its hold. If the hold detail says the
   helper did not move `node_modules/`, preserve it by hand too. A
   refused worktree is never removed. Git would discard ignored
   submodule data on removal, and the helper refuses instead. Scope to
   `<path>`. Inspect leftovers under `-` (not a repo).

   Use `--untracked-files=normal` (not `all`). A clean submodule can
   still hide a stash or unpushed commit; tag-only detached history is
   not counted. Manual inspection covers the following; the helper refuses
   any populated submodule either way:

   - `git -C <path> status --porcelain --ignored --untracked-files=normal`
   - `git -C <path> submodule status --recursive`
   - Probe:

     ```sh
     git -C <path> submodule foreach --recursive 'git status --porcelain --ignored --untracked-files=normal && git stash list && git rev-list --exclude=refs/tags/\* --glob=refs/\* --count --not --remotes && { git symbolic-ref -q HEAD >/dev/null || git rev-list HEAD --not --remotes --tags --count; }'
     ```

   Preserve everything else the helper refuses before rerunning it,
   including reproducible output, outside the repository by hand: move
   rather than copy, and never commit or push `.env` or other secrets.
   The helper never removes preserved content itself, and a backup ref
   alone does not clear the check. The
   [F4 Head Proof](../../docs/idd-resume-detail.md#f4-head-proof)
   section has the full steps. For a populated submodule, the operator runs
   `git -C <path> submodule deinit --all` after preservation, with the
   worktree still registered, and the helper is rerun; otherwise the session
   holds. Before
   removal, `cd` to primary; stay; revalidate:

   ```sh
   node scripts/resume-claim-routing.mjs --issue <issue-number> \
     --claim-id <claim-id> --agent-id {agent-id} --nonce <nonce> \
     --worktree <issue-worktree-path>
   ```

   `keep` / `already_owned` plus a matching lock means ours. Omitting
   `--worktree` (`owner_evidence_required` /
   `claim-id-match-without-independent-owner-evidence`) is incomplete:
   re-run with the flag. A remaining `stop` means do
   not remove the worktree. The helper never passes `--force`, and the F4
   session never runs `git worktree remove --force`. A forced removal of a
   submodule leftover is a manual operator action only, outside F4: it
   unregisters the path, so this helper cannot finish steps 4 to 6 after it.
   After a refused removal of a populated submodule, this helper instead moves
   the worktree's `modules` directory to `f4-preserved` by a rename and removes
   the worktree once more without `--force`; see the F4 Head Proof section of
   `docs/idd-resume-detail.md`.
   [Removed-cwd](../../docs/idd-helper-scripts.md#f4-branch-failure-routes).
   Resume-safe absence checks and the pre-removal branch-tip check are in
   [F4 Head Proof](../../docs/idd-resume-detail.md#f4-head-proof).
   The helper then runs:

   - `git worktree remove <path>`.
   - `git branch -d <branch-name>` (`-D` is denied; see
     `docs/permissions.md`). Local `{development-branch}`
     was fast-forwarded in step 4, so this shouldn't fail with
     `error: the branch '<branch-name>' is not fully merged`. If it
     still does, compare `git rev-parse <branch-name>` with `gh pr
     view {pr-number} --json state,headRefOid`: matching `MERGED`
     head → keep the branch, re-validate claim, comment, and let the
     helper continue to step 6 (`Next action: none`). The operator may
     later run `git branch -D <branch-name>` as a post-F4 action. That needs
     no helper rerun, which could not pass its proof check once step 5 has
     unregistered the worktree. Otherwise hold
     `local-branch-unmerged-commits`, stop before step 7, keep claim.

6. If GitHub auto-delete is disabled (`delete_branch_on_merge` is false),
   the removal helper deletes the remote branch in its apply run, through
   `delete-remote-branch`, with the verified `PR_HEAD_SHA_F3` as the expected
   SHA. If that step does not complete, the operator completes it by hand.
   When the setting could not be read, first confirm it with `gh api
   repos/{owner}/{repo} --jq .delete_branch_on_merge`; when it is true, step 6
   is skipped. Then delete the remote branch per
   [F4 Head Proof](../../docs/idd-resume-detail.md#f4-head-proof), with
   `delete-remote-branch`, a dry run first and `--apply` only for
   `would-delete`. Do not rerun the removal helper for step 6, because its
   proof dry run needs the worktree that step 5 already removed. The session
   continues from step 7 after the operator confirms. Steps 4 to 6 run only
   through the removal helper, WorkTrunk included; the session never runs the
   step 6 command by hand.
7. After steps 4–6, follow the
   [F4 Head Proof](../../docs/idd-resume-detail.md#f4-head-proof)
   to verify/repair the PR digest before the issue digest. Hold on failed
   or ambiguous evidence. Use its proof-bound `PR_HEAD_SHA_F3`; never
   use digest head as proof.
   Upsert `F3 merged` `Authoritative by` with both proven,
   distinct full SHAs, even if `human_merge` skipped F3 or the digest is
   missing/stale. Hold on duplicate, invalid, or incomplete proof.
   Use one `--last-checked` throughout. Dry-run fields: `Phase: F3 merged`,
   `Claim: {agent-id} / {claim-id}`, `Branch: {branch-name}`,
   `Open blockers: none`, `Next action: F4 cleanup then F5 discover`,
   `Authoritative by` both SHAs. Apply `create`/`update` with
   `--claim-issue {issue-number} --claim-id {claim-id} --agent-id {agent-id}`;
   re-validate before/after. Lost ownership stops confirmation and later
   F4 mutations. Confirm `noop` with identical fields/timestamp. On
   duplicate, invalid, or inconclusive results, keep claim, re-validate
   before hold, and stop before issue digest or unclaim (#3728/#3730); if
   lost, post no hold.
   Re-validate before each mutation below. While your claim remains
   active, upsert the issue digest with `Phase: F4 complete`, `Claim:
   none`, `Branch: none`, `Open blockers: none`, `Next action: none`,
   and `Authoritative by` the merge SHA (#3079). Accept only
   `create`/`update`/`noop`; otherwise keep claim, re-validate, post the
   helper-output hold, and stop. For each issue in step 1's closing set
   (a bound provisional source is never in it), re-validate, read state
   once, then re-validate before closing if open (a racing close
   counts). On failure, hold; do not retry or unclaim.
   Finally, while the claim still matches, post your
   `{agent-id}` / `{claim-id}` `unclaimed-by` (see
   [Unclaim format](idd-overview-core.instructions.md#unclaim-format))
   to release it (#2220). If ownership is lost, stop all later mutations.

## F5 — Loop

Return to `idd-discover.instructions.md` only when continuing in-process.
F4-complete/F5 is the **safe session-exit boundary**: under context
pressure, exit directly here; a fresh session re-enters Discover — see
the autopilot operating model in
[`docs/idd-workflow.md`](../../docs/idd-workflow.md).
