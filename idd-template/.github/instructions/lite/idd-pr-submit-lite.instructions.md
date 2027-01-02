# IDD — PR Submit Phase (Lite) (D1-D4)

`{default-branch}`: the GitHub default branch. `{development-branch}`: the base
branch (`developmentBranch`, or the default branch when absent).

Lite profile; same as `idd-pr-submit.instructions.md` for one
claimed, implemented issue.

## Helper runtime contract

- Helper-enabled profiles use named helpers; missing, failing, or
  state-conflicting helpers mean stop and ask (no prose fallback).
- Read `fix-validate` and `pre-push-validate` from
  `.github/idd/config.json`'s `commands` mapping; if unreadable, stop and ask.
- Judge each run by exit status (Bash `${PIPESTATUS[0]}` or
  `set -o pipefail`); filtered output cannot prove success (#3139).
- `instructions-only`: use `idd-pr-submit.instructions.md`.
- Phase mismatch is a bug.
- Resolve active-profile `idd-local-admission` via manifest/docs; pass
  each configured string once as `-- <shell> -c <string>` (one argument).
- If set in repo policy, admit `localExec.admission.testCommand` likewise.
- Read the exit status with its `local-admission:` stderr line.
  "command not started" (`2`/`75`) or "not accepting commands" (`69`): no
  start. "lock stays held" (`2`): started, result unknown. "outcome unknown"
  or "pueue error" (`3`): may still run; check the task. Report. Do not
  rerun, push, or mark as pass/flaky. If none match, use the
  command's own status.

## Stop-and-ask conditions

- The active claim is ambiguous, disputed, or lost.
- The current directory is not the sibling worktree for the claimed
  branch, or the claimed branch is not the current branch.
- A required helper or validation command is unavailable, invalid, or
  disagrees with live state.
- The branch already exists on the remote **and** has an open PR **and**
  the branch-conflict-state helper's `syncRecommendation` is not `none`
  (after the `recheck` retry budget in D1 step 1, if applicable) — this
  file covers only the pre-first-push rebase; the post-publication
  merge-based resync or a closer live-state read is out of scope.
  (A pushed branch with **no** open PR yet is not this case: skip
  straight to D2 (claim re-read, **pre-push-validate**, then a normal
  push — never force), then D3. An open PR with
  `syncRecommendation: none` is not this case either: run D3.5's
  check, then skip straight to D4.)
- D1's rebase hits a content conflict this session cannot resolve
  mechanically.
- After D1, `git branch --show-current` is empty (detached HEAD) and one
  re-attach-and-re-rebase attempt still fails.
- D3.5's closing-keyword self-check, or the `closingIssuesReferences`
  match (a pending registration excepted), still fails after one edit.
- The required-check set for D4 cannot be determined: `ci-wait-state`'s
  `requiredChecks.status` reports `unreadable` (protection or ruleset
  reads are unreadable), `source-pinned`, `plan-limited`, or
  `no-required-checks` with empty or failing `checks[]`, unless
  `allowedByPolicySetting` is exactly
  `ciGate.allowNoRequiredChecksInGlobalOnly` — see D4 step 3/4.
- A failed required check on which `idd-ci-lite.instructions.md` stops
  (D4 step 5), or `idd-advisory-convergence` is failing and no case of
  D4 step 8 routes it.
- D2's push needs `--force-with-lease` outside the one named exception
  below.
- D4's polling detects the PR head SHA changed mid-wait (someone else
  pushed while this session was waiting).

## Pre-mutation guard

Before any commit, push, rebase, claim heartbeat, reply, resolve,
reviewer request, or other GitHub side effect, confirm all of the
following:

1. The active claim still uses this session's claim id.
2. If this session posted an activation nonce for the current claim,
   confirm it still wins (no later trusted marker for this claim id
   won the tie-break instead).
3. The current directory is the sibling worktree for the claimed branch:
   run `git rev-parse --show-toplevel` and compare it to
   `../<repo-name>.<normalized-branch>` (the claimed branch with every
   `/` replaced by `-`), resolved from the active claim's `branch:`
   field per the B1 naming convention. A mismatch means stop; do not
   auto-relocate.
4. `git branch --show-current` equals the claimed branch.
5. Acquire the worktree-local claim lock with the profile-selected
   `claim-lock` helper (`node scripts/claim-lock.mjs --acquire
   --worktree <this-worktree-path> --agent-id <id> --claim-id <id>`, or
   the package-manager-profile `idd:claim-lock` command with the same
   arguments, or the profile-selected equivalent — resolve the exact
   command from `docs/idd-helper-scripts.md` if unsure). A `collision` result is
   fail-closed: stop rather than proceed. Then, separately, run
   `--read-tokens --worktree <this-worktree-path> --claim-id <id>`
   and require `present: true` with no `malformed`; otherwise recover
   per `docs/idd-helper-scripts.md` (gated: each step succeeds,
   `reacquired: true` both ends), else stop.
6. If any check fails, stop.

## D1 — Sync {development-branch} before first push

This section's rebase only applies **before the branch's first push**.

1. Check whether the branch has been pushed:
   `git ls-remote --exit-code origin "refs/heads/{branch-name}"`
   (the `refs/heads/` prefix matters: a bare branch name also matches a
   same-named tag). Exit 2 means no matching branch — continue with
   steps 2-9 below. Exit 0 means the branch already exists on the
   remote; stop on any other nonzero exit status. When it already
   exists, do not rebase it — instead check for an open PR:
   `gh pr list --head {branch-name} --state open --json number --jq
   '.[0].number // empty'` (`// empty` avoids misreading an empty
   list's literal `null` as a real PR number).
   - No output (empty): D2's push already happened in an earlier,
     interrupted session. Skip the rest of D1 (nothing to rebase) and
     continue at D2 (claim re-read, **pre-push-validate**, then a
     normal push — never force), then D3.
   - An open PR exists: read its `syncRecommendation` with the
     profile-selected branch-conflict-state helper —
     `node scripts/branch-conflict-state.mjs --pr <pr-number>`, or the
     package-manager-profile `idd:branch-conflict-state` command
     (resolve the exact command from `docs/idd-helper-scripts.md` if
     unsure) — it already accounts for whether a merely-`BEHIND` head
     needs a resync (an up-to-date-head branch-protection requirement)
     rather than treating every non-`CLEAN` state the same:
     - `syncRecommendation: "none"`: D1-D3 are complete. Before D3.5,
       verify the live base with
       `gh pr view <pr-number> --json baseRefName`. Require the
       `{development-branch}` resolved at B1; on read failure or mismatch,
       hold and do not retarget. On a match, run D3.5, then D4 (CI).
     - `syncRecommendation: "recheck"` (mergeability still computing):
       re-run the helper after a short wait, up to 3 attempts; only a
       result still `"recheck"` after that budget falls through to stop
       per the condition above.
     - Any other value (`"merge-base"`, `"policy-required-update"`,
       `"force-push-exception"`, `"hold-unknown"`, or the helper is
       unavailable, fails, or disagrees with live GitHub state): stop
       per the condition above (out of this file's scope).
2. Run `git fetch origin {development-branch}`.
3. If `git merge-base HEAD origin/{development-branch}` equals
   `origin/{development-branch}`, the branch already contains every commit on
   `{development-branch}` — skip the rebase and go to D2.
4. **Before rebasing**, pick the signing tier (a signing failure never
   stops D1): primary signing, else a wrapper for arbitrary git
   subcommands, else unsigned. Skip a signer that needs a terminal (GPG
   pinentry or a hardware-touch path; issue #2844). An unsigned fallback
   drops the replayed commits' signatures; record it on the issue.
5. Rebase onto `origin/{development-branch}` at that tier: plain
   `git rebase origin/{development-branch}`; the wrapper, `git -c
   gpg.format=ssh -c user.signingkey=<abs-path> -c commit.gpgsign=true
   rebase origin/{development-branch}` (or a repo alias; a commit-only alias
   will not run `rebase`); or `git -c commit.gpgsign=false rebase
   origin/{development-branch}`.
6. If the rebase hits a content conflict, resolve it and continue with the
   tier's own `--continue` form, such as `git -c commit.gpgsign=false rebase
   --continue` (plain `--continue` re-signs). If a signed `--continue`
   fails, use the next signer's; with none left, abort and restart unsigned
   (step 7); an unsigned failure holds.
7. Failed write — rebase in progress, index holds the replay, branch
   tip still the pre-rebase commit, and the commit object was never
   written with no staged content conflict: run `git rebase --abort` to
   restore the branch tip, then
   restart the **full** rebase at the next tier's step 5 form, last
   `git -c commit.gpgsign=false rebase origin/{development-branch}`; a
   conflict there goes to step 6, any other failure holds.
   This replays the stack; never replace with a one-commit cherry-pick.
   Do not run `git commit --amend -S` or `git commit --amend '-S'`.
   A staged content conflict follows step 6.
8. After the **entire** rebase completes, if any file was hand-edited during
   conflict resolution, run **fix-validate** now, against the final rebased
   state, and commit any resulting changes before continuing. Then verify both:
   - `git branch --show-current` is non-empty (HEAD is not detached).
   - The expected local commit appears in `git log --oneline
     origin/{development-branch}..HEAD` (not local `{development-branch}`, which
     this file never fast-forwards and so can be stale).
9. If a finished rebase left HEAD detached, re-attach once with
   `git checkout {branch-name}`, repeat this D1 rebase (at the tier in
   use, unsigned last), then re-verify both
   checks in step 8. If recovery still fails, stop and post a hold
   note naming the branch state.

Once the branch is pushed, treat it as published review history: a later resync
merges `{development-branch}` into the branch through the E-phase review loop
instead of returning to this D1 rebase path.

## D2 — Verify claim, lint, push

1. Re-read the issue. The active claim must still use this session's
   claim id. If it is missing, released, or held by a different claim id
   (even under the same agent id), the claim was lost — stop.
2. Run **pre-push-validate**. (E2E tests are verified by CI; do not run
   them locally.) Skip this step when B3 recorded an S-to-M assessment SHA:
   step 3's helper runs the gate itself.
   On win32, the gate runs **pre-push-validate-windows** when the
   repository's `.github/idd/config.json` sets it to a usable command;
   otherwise it runs **pre-push-validate**.
3. If B3 recorded an S-to-M assessment SHA (see the S-to-M correction in
   `idd-work-lite.instructions.md`), publish only through the profile-selected
   `claimed-push` helper, run from the claimed worktree with
   `--issue {issue-number} --claim-id {claim-id} --agent-id {agent-id}
   [--nonce {nonce}] --expected-scope-sha256 {assessment-sha256} --apply`.
   Its `--apply` runs the gate and the push, so skip the plain push.
   Require `pushed: true`. If it is false at a failed `scope` step whose
   reason is an over-limit candidate set (not `advisory-drift` or an
   unreadable audit), first reassert the claim
   (`resume-claim-routing.mjs --issue <n> --assert --agent-id {agent-id}
   --claim-id {claim-id} --nonce {nonce}`), then record the pre-push
   `scope-overrun` evidence: dry-run, then add `--apply` to `node
   scripts/post-idd-marker.mjs --type scope-overrun --target issue
   <issue-number> --agent-id {agent-id} --effort <S|M|L> --candidate-files
   '<JSON array of paths>'`. Then follow its `nextAction` (the work-phase
   route in `idd-work-lite.instructions.md`). Otherwise follow its
   `nextAction`.
   Otherwise push the branch: `git push -u origin {branch-name}`, plain on
   first publication or a no-open-PR resume (D1 step 1). Use
   `--force-with-lease` only
   when the branch is already published, a repository policy permits a
   force-push exception, and this exact exception already required a rebase.
   Otherwise stop per the condition above, without `--force-with-lease`; the
   merge-based resync path is out of scope.
4. New CI job: land it `workflow_dispatch`-only first (if its workflow file
   isn't on `{default-branch}` yet, land a bootstrap PR for just the trigger
   wiring first — `gh workflow run` can't dispatch a branch-only file), validate
   with a manual dispatch run, commit the trigger-flip edit, re-run
   **pre-push-validate**, and push, before D3.

## D3 — Create PR

Use B1's `{development-branch}`: only absent `developmentBranch` falls back
to live default; unreadable or invalid policy stops. Create with
`gh pr create --base {development-branch}`. On resume, stop unless live
`baseRefName` matches (no retarget). See `idd-helper-scripts.md` for the
branch fixture.

1. Before drafting the body, check whether
   `.github/pull_request_template.md` exists; if it does, shape the
   body to that template's sections from the start.
2. Create the PR using GH CLI (`gh pr create`) or GH MCP, with a body
   satisfying the rules below.
3. The PR body must include: a concise summary, a closing keyword line
   for the claimed issue, recommended follow-up issues (if any), and
   background/rationale only when it materially affects review. Ground
   any background/rationale only in the issue discussion, commits,
   diff, or explicit operator instructions — omit rather than
   speculate. The prose sections follow the resolved `authoringLanguage` value
   from `.github/idd/config.json` (fixed tag, the claimed issue's own body
   language for `match-source`, or English if absent — see
   [Authoring Language](../../../docs/customization.md#authoring-language));
   this never changes a machine-parsed marker or exact-regex-matched
   visible line — the closing keyword line stays canonical English,
   since GitHub's parser and D3.5's regex below match only English
   keyword forms.
4. **Closing keyword**: write a plain-text line such as `Closes #N` for
   the claimed issue number, on its own line. GitHub recognizes these
   keyword forms (case-insensitive): `close`, `closes`, `closed`, `fix`,
   `fixes`, `fixed`, `resolve`, `resolves`, `resolved`. Never wrap the
   keyword in inline code, a fenced code block, or a block-quote `>`
   prefix — GitHub does not detect the keyword in any of those forms,
   and the linked issue will not auto-close on merge.
5. **Negation-blind detection**: GitHub matches a keyword immediately
   adjacent to a `#N` with no concept of negation — never place one
   next to a `#N` you don't intend to close, even inside a "not"
   clause; reorder the sentence instead.
6. **Multiple closes**: repeat the keyword for each issue — `Closes #1,
   closes #2` closes both; `Closes #1, #2` closes only the first.
7. If CODEOWNERS or expected reviewers are not auto-assigned, request
   them explicitly: `gh pr edit {pr-number} --add-reviewer
   {reviewer-login}`.
8. **Do not create follow-up issues directly** — never call `gh issue
   create` (or the REST issues API) yourself. Recommended follow-ups
   stay in the PR body prose above; if one is important enough to file
   now, invoke the `issue-authoring` skill (Stage 1 hold; continue
   to its Stage 2 narrow auto-release exception when the published
   body carries the `review-fix-loop-cutoff` defer-source marker).
9. **Live-operator-directed immediate-fix carve-out**: a live operator
   may direct an unrelated blocking-bug side-fix instead of routing it
   through `issue-authoring` first. Cross-reference the originating
   issue with `Refs #N` — never `Closes`/`Fixes`/`Resolves`. D3.5
   applies only to the side-fix's linked issue, if any. Branch/
   worktree/claim mechanics: undefined; see
   `idd-pr-submit.instructions.md`'s carve-out.

### D3.5 — Verify closing keyword detection

Read PR base and repo default live; missing or unreadable stops. If unequal,
keep D3 keyword, skip all D3.5 steps below, then close the issue after F3
under F4 (#4697): non-default bases have no closing refs or auto-close.
Compare against the live default, not the configured base.

1. Fetch body, closing references, and `createdAt` with `gh pr view`; strip
   fenced code blocks, inline-code spans, and block-quoted lines from body.
2. Search the remaining plain text for the claimed issue `<N>` with this
   one-line pattern; do not wrap it inside the alternation:

   ```text
   (?im)\b(close[sd]?|fix(e[sd])?|resolve[sd]?):?\s+#<N>\b
   ```

   Matching is case-insensitive. If absent, add a plain-text closing line
   and repeat steps 1-2 once; if still absent, post a hold with the PR URL.
3. Require `closingIssuesReferences` to equal D3's deliberate closing set
   (normally just `<N>`). Separate any extra issue reference from a keyword.
   A missing reference is async registration (#3632) only when the body has
   the matching keyword and `createdAt` is under 4 hours old: do not edit, toggle
   draft, or reopen; continue to D4 and poll the field. Otherwise, fix the
   body and repeat this check once; if it still mismatches, hold with the PR
   URL.
4. A commit message closing keyword counts too: never place one next
   to an issue outside the closing set. F2's `closing-set` rechecks the
   final HEAD and blocks on a stray close.

## D4 — Wait for CI

These are two different helpers with different jobs: the policy helper
never reads live check state, and the state helper never resolves
timeouts. Use both, not either alone.

**Waiting mode**: wait synchronously by default. Only background this
wait when it is confirmed to route completion back to this same
session/turn; otherwise it can strand the session past its handoff point
with no one left to act on the result.

**HEAD-drift detection**: on the first poll, record `ci-wait-state`'s
`headRefOid`. On every later poll in this same wait, compare the fresh
`headRefOid` against that recorded value. If it differs, someone pushed
to this branch while waiting — stop per the condition above rather than
proceeding to E1 on results for a HEAD this session never validated. Do
not resume this wait on its own: a fresh D4 entry over the new HEAD is
for whoever resolves the stop.

**Duplicate check instances**: the state helper's `checks[]` array can
hold more than one entry for the same `checkName` — a rerun leaves the
earlier instance in place alongside the fresh one, and the raw array is
not pre-deduped. It is keyed by `(checkName,
workflowName)` so two independent checks sharing a display name across
workflows stay distinct. Before evaluating `checks[]` below (steps 3,
5, and 6 all read it): for a **`required`** entry (steps 5 and 6's own
set), reduce by `checkName` alone — the required-check gate itself
matches by name alone, and a rerun's `workflowName` can differ from
the run it supersedes. For a **non-required** entry (step 3's
fallback), reduce by the full `(checkName, workflowName)` pair
instead, to avoid conflating independent checks. Either way: an entry
with no `completedAt` (still in flight) always outranks one that has
completed, regardless of `startedAt` — a live rerun can never be older
than the run it supersedes. Once both have completed, the later
`completedAt` wins.

1. Use the profile-selected **ci-wait-policy** helper to resolve the
   running/generation timeouts and the rerun budget:
   `node scripts/ci-wait-policy.mjs`, or the package-manager-profile
   `idd:ci-wait-policy` command (resolve the exact command from
   `docs/idd-helper-scripts.md` if unsure). This helper is read-only and
   does not poll CI itself.
2. Use the profile-selected **ci-wait-state** helper for the actual
   required-check snapshot (poll it again on each wait iteration):
   `node scripts/ci-wait-state.mjs --pr <pr-number>`, or the
   package-manager-profile `idd:ci-wait-state` command (same
   `docs/idd-helper-scripts.md` resolution as above). Pass
   `--global-only` only when both conditions in
   `docs/global-only-profile.md` hold. Read its
   `requiredChecks.status` field: `success`, `pending`, `failing`,
   `missing`, `no-required-checks`, `source-pinned`, `unreadable`, or
   `plan-limited`.
   If either helper is unavailable, fails, or disagrees with live
   GitHub state, stop and ask — do not re-derive branch-protection or
   ruleset rules by hand.
3. **`no-required-checks`**: a repository can legitimately have no
   _required_ checks while still running normal CI, so this is not
   automatically a stop. Instead, fall back to the same helper's
   `checks[]` array (every check present for this HEAD, not just
   required ones) and its per-check `status`: every entry `success` →
   proceed to step 7; any entry `pending` or `unknown` → continue at
   step 6, which applies its timeout math to every entry this route
   names, not only `required` ones. First, if the same helper reports
   `allowedByPolicySetting` exactly as
   `ciGate.allowNoRequiredChecksInGlobalOnly`, proceed to step 7. That
   exact allowance means the active global-only opt-in found no present
   check run; `action_required` runs count as absent, even if they appear
   in `checks[]` with status `failure`. Otherwise, every entry `success`
   → proceed to step 7; any entry `pending` or `unknown` → continue at
   step 6 (poll again — `unknown` is not settled); any entry `failure`
   → stop per the condition above; and empty `checks[]` → stop per the
   condition above. The opt-in is available only when the helper was
   called with `--global-only` and the global-only profile is active.
4. **`unreadable`** (a branch-protection or ruleset read could not be
   determined), **`source-pinned`** (a ruleset or integration-pinned
   required check exists but cannot be enumerated by name), or
   **`plan-limited`** (the plan has no server-side required checks and no
   substitute list is declared): always stop per the condition above —
   never fall back to `checks[]` as `no-required-checks` does. For
   `plan-limited`, post the hold comment that
   `idd-ci-lite.instructions.md` words in its stop list.
5. **`failing`**: check every `checks[]` entry where `required` is
   true and its `checkName` is not `idd-advisory-convergence`
   (`requiredChecks.missingNames` is always empty for this status —
   see step 6's `missing` route for that case). If **all** are
   `success`, `idd-advisory-convergence` is the sole non-passing
   required check — go to step 8's exception instead of stopping
   here. If **any** has `status: "failure"`, stop per the condition
   above (outside this file's mechanical scope to fix or rerun).
   Otherwise — none failed, but at least one is still
   `pending`/`unknown` — apply step 6's timeout/on-timeout handling to
   just those unsettled entries, never `idd-advisory-convergence`
   itself (already completed), then re-read this step once they
   settle.
6. **`pending`** or **`missing`** (an expected required check has not
   posted a result yet), or any `pending`/`unknown` entry reached via
   step 3's fallback: keep polling until `success`, `failing`, or a
   timeout. Entries to evaluate: for this direct route,
   every still-non-`success` required entry, plus each name in
   `requiredChecks.missingNames` (a required check with no `checks[]`
   entry at all); for step 3's fallback, every still-non-`success`
   entry regardless of `required` (a `no-required-checks` repository
   marks none `required`). **Determine
   timeout from server timestamps, not a client clock estimate**: the
   helper always reports `startedAt` as a string, empty when absent —
   test for non-empty, not merely present. If it is non-empty, elapsed
   is server time minus `startedAt`, timed out past ci-wait-policy's
   `runningTimeout`. If it is empty (queued) or the entry is a
   `missingNames` name with no `checks[]` entry at all, elapsed is
   server time minus this wait's own first poll time, timed out past
   `generationTimeout` instead — its running-timeout has not begun.
   **On timeout**: identify the stalled check (`checkName` plus `url`
   if present). No case below has a run `gh run rerun` can target
   unless the entry has both `type: "check-run"` and a non-empty
   `url` — stop per the condition above and post a hold note naming
   the check for any of: it is a `missingNames` name with no
   `checks[]` entry at all (so no `url` either); its entry has `type:
   "status-context"` (a Commit-Status), whose `url` points at an
   external target rather than an Actions run; or its entry has `type:
   "check-run"` but an empty `url` (the upstream `detailsUrl` was
   itself absent); or its `startedAt` is still empty (the run never
   started, so do not rerun). Otherwise resolve the rerun
   decision directly from the run's own live state:
   `node scripts/ci-wait-policy.mjs --run-id <run-id-from-url>`
   (`--owner`/`--repo` when targeting a different repository) — this
   derives the budget mechanically from the run's own `run_attempt`
   field, never this wait's own memory. If it allows
   a rerun, rerun that check once as a **whole-run rerun, not
   `--failed`** (`gh run rerun <run-id-from-url>`) — a stalled check
   has no failed jobs to selectively rerun, only a run that never
   finished — and resume polling. If it is `hold`, or the timeout
   recurs after a rerun, stop per the condition above and post a hold
   note.
7. **`success`**: proceed to `idd-review-snapshot-lite.instructions.md`
   (E1).
8. **Exception**: `idd-advisory-convergence` is the only
   non-passing required check. Take the first case that fits; if none
   does, stop per the condition above. `pending` is a field of the JSON
   verdict in that check's own run log.
   - **Bot-gated `action_required`**: if the check is stuck at
     `action_required` from a gated bot-triggered run (for example
     Copilot's review event) pending approval, a rerun of that gated run
     itself keeps the original actor's privileges and re-enters
     `action_required`, and `checks[]` carries no actor/event field to
     tell which instance is safe to rerun instead. Use the
     profile-selected **rerun-advisory-convergence** helper
     (`node scripts/rerun-advisory-convergence.mjs --pr <pr-number>`,
     read-only) to classify every instance and print the exact `gh run
     rerun` command for the rerun-eligible one, run that command
     verbatim, then resume step 6's polling for this one check.
   - **Waiver**, whatever `pending` says: a maintainer has posted a valid
     **and effective** external-check waiver for this exact HEAD
     (effective per `idd-pr-submit.instructions.md` D4:
     `deadline.passed` is true or `terminal.state` is
     `COPILOT_UNAVAILABLE`). Rerun the check once (`gh run rerun
     --failed <run-id>`, using the run id from `checks[]`'s entry for
     it) so it reflects the waiver, then resume step 6's normal polling
     for this check. If it settles to `success`, go to step 7. If
     step 6's timeout elapses while it is non-passing, stop; do not
     rerun a second time.
   - **`pending: true`** (the check ran before Copilot's review, an
     expected race): run `advisory-wait-state` as
     `idd-advisory-wait-lite.instructions.md` says. `outcome: SATISFIED`
     with `lastCopilotCommit` equal to the head: only the check is old,
     so rerun it with the helper of the first case (if it prints no
     command, stop/ask), then resume step 6's polling. Any other result:
     exit CI-wait and go to E1, which hands the request or wait to E14.
   - **`pending: false`** with outstanding review reasons (thread
     disposition or actionable item count on the latest review): exit
     CI-wait and go to E1; only E-phase disposition turns it green.

   The check stays required in every case, and F2 re-verifies it before
   merge.
