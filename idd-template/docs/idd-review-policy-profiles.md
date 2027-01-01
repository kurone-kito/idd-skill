---
type: guide
title: IDD Review Policy Profiles
description: Names the supported PR review policy profiles and the instruction files an adopter must edit to select one other than the quiet-window or copilot-advisory profiles.
tags: [review-policy, profiles]
---

# IDD Review Policy Profiles

IDD separates the execution loop from the pull request review policy as
much as possible. The default template ships with the `quiet-window`
review policy, which works with any reviewer, but adopters should choose
a profile explicitly before they treat the imported workflow as final.

This page names the supported policy shapes and the instruction files
that need customization when a repository does not use the default.

## PR Review Profile Summary

| Profile            | Use when                                                                                      | Review signal                                                                                                                                                                                                                                                                                           | Merge gate                                                                                            |
| ------------------ | --------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- |
| `quiet-window`     | The repository wants the distributed default: reviews from any bot or person.                 | Configured reviewers are requested; every review that arrives is triaged.                                                                                                                                                                                                                               | CI, human/required reviewer states, unresolved conversations, and the quiet-window review wait.       |
| `copilot-advisory` | The repository wants GitHub Copilot as its advisory reviewer.                                 | GitHub Copilot is requested after review-fix pushes and before merge freshness checks, unless the head is settled by the low-risk tier: the convergence verdict's lowRiskTier.tier is "low-risk", AND the helper outcome is SATISFIED, AND copilotPending is false, AND sameHeadMarkerPresent is false. | CI, human/required reviewer states, unresolved conversations, and the Copilot advisory wait.          |
| `human-required`   | A maintainer, CODEOWNER, or required reviewer must approve every PR.                          | Human review is the authoritative review signal.                                                                                                                                                                                                                                                        | CI, branch protection, required reviewer approval, and unresolved conversations.                      |
| `no-advisory`      | The repository intentionally relies on CI and branch protection without an advisory reviewer. | No bot advisory reviewer is requested by IDD.                                                                                                                                                                                                                                                           | CI, branch protection, human review only when configured outside IDD, and unresolved conversations.   |
| `external-bot`     | The repository wants a non-Copilot advisory bot.                                              | A named review bot provides advisory feedback with a stable completion signal.                                                                                                                                                                                                                          | CI, human/required reviewer states, unresolved conversations, and the external bot's advisory signal. |

## Default Profile

`quiet-window` is the distributed default. The phase files implement it
directly, so it needs no edits; see
[Quiet-Window Profile](#quiet-window-profile). `copilot-advisory` keeps
working unchanged, with this behavior:

- E14 can request a Copilot re-review for the current PR head.
- F2 and F3 can wait or hold based on Copilot advisory state.
- Copilot's inline review-thread comments are PATH A; Copilot's other
  comments and CI advisory comments are handled as PATH B feedback
  during review triage.

Use `copilot-advisory` when GitHub Copilot pull request review is available
and the operator accepts it as an advisory signal rather than a required
human approval.

The advisory wait windows, request cap, and CI wait defaults are named in
[IDD policy constants](policy-constants.md), so adopters can record those
values separately from the review profile choice.

## Profile Artifacts

The exported template includes profile artifacts under `profiles/`.
In the idd-skill source repository, find those artifacts at
`idd-template/profiles/`; in adopter repositories, they live at
`profiles/`. Each non-default artifact is a documented
patch surface that records adopter-owned values, files to edit, and
verification evidence for the selected profile.

Use the artifact when choosing `human-required`, `no-advisory`, or
`external-bot` instead of reconstructing the edit surface from memory.
The checklist below remains the policy contract; the artifact packages
that checklist into a reusable onboarding unit.

## Human-Required Profile

Use `human-required` when a person, CODEOWNER, or required reviewer is
the review authority. IDD can still collect and triage review feedback,
but the Copilot advisory wait should be removed or disabled.

Customize these surfaces after import:

- `.github/instructions/idd-review-fix.instructions.md`: remove the E14
  Copilot re-review request and wait path.
- `.github/instructions/idd-pre-merge.instructions.md`: make required
  reviewer approval and branch protection the explicit F2 review gate.
- `.github/instructions/idd-merge.instructions.md`: remove final
  Copilot advisory rechecks while keeping CI, claim, freshness, and
  unresolved-thread checks.
- Repository settings: configure CODEOWNERS, required reviews, or
  branch protection outside IDD.

## No-Advisory Profile

Use `no-advisory` only when the repository intentionally wants the
lightest PR policy: CI, branch protection, and any human review rules
configured outside IDD. This profile should not silently weaken an
existing required-review policy.

Customize the same phase files as `human-required`, but document that
there is no advisory reviewer to request, wait for, or recover. Keep the
normal review snapshot and triage phases because human comments can
still arrive on a PR.

## External-Bot Profile

Use `external-bot` when a repository wants an advisory reviewer such as
a third-party review bot instead of GitHub Copilot. Treat the bot as
advisory only if it has all of these properties:

- A stable GitHub actor identity or requested-reviewer signal.
- A clear way to prove the bot reviewed the current PR head.
- A clear completion, skipped, or unavailable state.
- A policy for classifying the bot's comments as PATH A or PATH B.

Customize these surfaces after import:

- `.github/instructions/idd-advisory-wait.instructions.md`: replace
  Copilot-specific fetch, request, pending, and wait logic with the
  external bot's equivalent signals.
- `.github/instructions/idd-review-fix.instructions.md`: request the
  external bot after pushes, or document why it is requested outside IDD.
- `.github/instructions/idd-pre-merge.instructions.md` and
  `.github/instructions/idd-merge.instructions.md`: replace Copilot
  advisory rechecks with the external bot gate.
- `.github/instructions/idd-review-snapshot.instructions.md` and
  `.github/instructions/idd-review-triage.instructions.md`: update PATH
  B rules if the external bot's comments are advisory.

If the external bot can produce blocking `CHANGES_REQUESTED` reviews or
decision-relevant comments, classify those items as PATH A unless the
operator explicitly narrows them.

### Configuring a primary and one or more optional secondary advisory bots

The `advisoryWait.primaryBotLogin` and `advisoryWait.secondaryBotLogin`
config fields let a profile choose which bot the advisory-wait gate tracks and
add one or more **optional, non-gating** fallbacks. Set
`advisoryWait.primaryBotLogin` to route the gate to a non-Copilot bot (it
defaults to Copilot). Set `advisoryWait.secondaryBotLogin` to a second
requestable review bot — or an array of several — when the repository wants
one or more fallbacks while the primary is throttled: IDD then requests each
configured secondary **once per HEAD** only when the primary is
cap-exhausted or stalled / rate-limited. Every secondary is a
**supplement only** — none of them ever satisfies the primary advisory-wait
gate, receives a primary `advisory-wait` marker, or consumes the primary's
request cap, and each one's output is ordinary advisory input (classified
PATH A / PATH B by the snapshot and triage rules). Leaving
`advisoryWait.secondaryBotLogin` unset (or a value that normalizes to an
empty list, for example every entry equal to the primary) sends no secondary
request. Pick each secondary from a requestable reviewer whose
`--add-reviewer` request appears on the PR timeline so the once-per-HEAD
guard can observe it. A configured `advisoryWait.secondaryQuietWindow`
(F2's quiet-window wait) settles on its window set, which differs from the
request list: every non-primary advisory bot in `advisoryBotLogins` (the two
default review bots, CodeRabbit and Codex, when none is resolved), plus the
explicit `advisoryWait.secondaryBotLogin` entries, minus both identities of
the primary bot (its `advisoryWait.primaryBotLogin` login and its REST
login). The window set is empty only when every listed login is a primary
identity, for example when `advisoryBotLogins` lists only the primary and
`advisoryWait.secondaryBotLogin` is unset. Then no bot can settle or decline
the window, and it runs its full length from the last substantive review
activity (with no such activity to anchor on, it reports elapsed). See
[IDD policy constants](policy-constants.md) for the exact fold rule.

## Quiet-Window Profile

Select it with `"reviewPolicy": "quiet-window"` and tune it with the
`reviewWait` keys (see [Review wait defaults](policy-constants.md#review-wait-defaults)).
It does not depend on any one review bot. It replaces the advisory-bot wait
at every caller: D4, E1's CI precondition, E12, E14, the zero-accepted
re-review gate, F2, and F3. Under it, skip the AW1-AW6 gate decisions, the
secondary-bot supplement, the E12 first-push hold, and the terminal Copilot
routing in `idd-advisory-wait.instructions.md`. The `advisory-wait-state`
helper, when there is one, still runs, but only its `reviewWait` object
counts: ignore its top-level `outcome`, `f3Outcome`, and recovery fields, and
do not pass
`--wait`, which stops on the top-level `outcome`.

A **counted review** is a submitted review (not `PENDING`) from any login,
in state `APPROVED` or `CHANGES_REQUESTED` or with a non-blank body, that
carries no review-reply stamp and no hidden IDD marker, and is not a
could-not-review notice. Review rounds count counted reviews, not Copilot
reviews.

A **could-not-review notice** is a `COMMENTED` review that says a review could
not run. It is not a counted review: it does not end the wait early, does not
move the quiet-window anchor, and does not raise the review count. The marker
and heading tests below read the body without its code fences and inline code
spans, so a real review that quotes a notice in a code fence or an inline code
span is still a counted review. It is one of these, and approvals and change
requests are never one:

- From CodeRabbit, Codex, or Copilot, a rate-limit, usage-limit,
  review-limit, skipped-review, paused-review, or already-reviewed notice.
- From Copilot, its error notice ("Copilot encountered an error and was unable
  to review this pull request") or its notice that it "wasn't able to review
  any files".
- From Copilot, any other body that is not a review: it has no line that
  starts with the overview marker `<!-- ccr-overview-v2 -->`, and it is not a
  legacy overview. A real review can open with a quoted `> [!NOTE]`
  line before the marker (observed 2026-11-05 on PR `#5047`, review
  5787644532, and 2026-11-08 on PR `#5120`, review 5817449220).

A human review that only quotes such a notice is a counted review (preventive;
no observed incident yet). Observed 2026-12-07 and 2026-12-08 on PRs `#5571`,
`#5540`, `#5541`, and `#5581`: Copilot posted its error notice and its
no-reviewable-files notice as `COMMENTED` reviews with a non-blank body, which
a test of the state and the body alone counted as a review.

### Requesting reviews

After the pull request opens (D4; Lite: its first E14) and after each push
(E14), run the `advisory-wait-state` command from [Outcome](#outcome) and
read `reviewWait` (with `helperRuntime` absent, take the values from
[Helper-free procedure](#helper-free-procedure)). Request a review from
each `reviewWait.requestReviewers` login that is not in
`reviewWait.reviewersOnHead` and has no pending request (run the query in
step 3 of the [Helper-free procedure](#helper-free-procedure), because
`gh pr view --json reviewRequests` leaves bots out; observed 2026-12-26 in
the review of PR `#5777`, issue `#5721`). Compare logins
case-insensitively and without a trailing `[bot]`; every Copilot login
counts as `copilot`. Run the claim revalidation gate immediately before
each request:

```sh
gh pr edit {pr-number} -R {owner}/{repo} --add-reviewer {login}
```

For any Copilot login, pass `@copilot`. If `gh` refuses a login, use the
REST endpoint with the account login (`copilot-pull-request-reviewer[bot]`
for Copilot):

```sh
gh api repos/{owner}/{repo}/pulls/{pr-number}/requested_reviewers -X POST -f "reviewers[]={bot-login}"
```

A failed request does not block: the quiet window still ends the wait. Note
it in the session report, not in a pull request comment, because a plain
comment counts as review activity and restarts the quiet window (observed
2026-10-12 on the secondary quiet window, issue `kurone-kito/idd-skill#4123`).
With an empty list, request nothing. Team requests are not supported.

### Outcome

Run the profile-selected `advisory-wait-state` command with `--pr`,
`--claim-id`, `--agent-id`, and `--trusted-marker-logins`, and read its
`reviewWait` object. With `helperRuntime` absent there is no such command;
follow the [Helper-free procedure](#helper-free-procedure) instead. F2 sees
the same outcome as the `review-quiet-window` blocker of
`pre-merge-readiness`. If the output has no `reviewWait` object, stop and ask
the operator (a delegated worker reports `held`): the policy is not
`quiet-window`, or the installed helper predates it.

| `reviewWait.outcome` | Meaning                                                                                                                                            | Action                   |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------ |
| `SKIPPED`            | The operator skipped the wait for this head.                                                                                                       | Satisfied.               |
| `EARLY_EXIT`         | A counted review is on this head, `missingReviewers` is empty, `pendingRequestCount` is 0 (a `null` count blocks it), and no thread is unresolved. | Satisfied.               |
| `QUIET_ELAPSED`      | `reviewWait.quietWindowMinutes` minutes have passed since `reviewWait.anchorAt`, the later of the head time and the newest review activity.        | Satisfied.               |
| `WAIT`               | None of the above.                                                                                                                                 | Wait, then run it again. |

While the outcome is `WAIT`, wait until `reviewWait.quietUntil` or for 10
minutes, whichever is sooner, then run the helper again; follow the
wake-up discipline in `idd-ci.instructions.md` (Lite:
`lite/idd-ci-lite.instructions.md`). A `null` `quietUntil` means the head time
is unknown: wait 10 minutes, and after three such reads in a row for one
head, stop and ask the operator (a delegated worker reports `held`). A
review that arrives meanwhile goes through E1 before F2 can pass, like any
other review. Lite sessions run this loop in E14; Lite E1 routes a `WAIT`
outcome there.

### Helper-free procedure

With no helper runtime (`helperRuntime` absent, or its profile
`instructions-only`) there is no `advisory-wait-state` command, so work out
the same `reviewWait` values by hand with `gh` and `git`. Every rule below is
the helper's own, so the outcome matches what it would print, or the wait
lasts longer. Do the steps in order for the current head, and redo them
whenever the head or the base branch moves. The guards below (base-repository
reads, retries and stops on failed or partial reads, head and base rechecks,
the check-suite fallback) answer failure modes raised on 2026-12-26 in the
review of PR `#5777`, issue `#5721`; preventive; no observed incident yet,
except where a step cites an observation.

1. **Settings.** Name the pull request's base repository in every call,
   because a fork checkout's `origin` can name the fork: replace `{owner}`
   and `{repo}` with that repository's own names (see the pull request URL),
   since `gh` fills a bare `{owner}` or `{repo}` from the checkout. Take
   the base branch from the first command and read the settings at that
   ref with the second, never from the working tree, so a pull request cannot
   edit its own wait or choose who may skip it:

   ```sh
   gh api repos/{owner}/{repo}/pulls/{pr-number} --jq '.base.ref'
   gh api --method GET -H "Accept: application/vnd.github.raw+json" "repos/{owner}/{repo}/contents/.github/idd/config.json" -f "ref={base-branch}"
   ```

   A missing file (the second command exits 1 with `HTTP 404`) is no
   configuration. Any other failure of either command, or an exit 0 whose body
   is not a JSON object, cannot establish the settings: stop and ask the
   operator (a delegated worker reports `held`). Read `reviewPolicy`,
   `reviewWait`, `markerPrefix` (default `idd-skill`), and
   `trustedMarkerActors`. If the file or `reviewPolicy` is missing, or
   `reviewPolicy` is not `quiet-window`, this profile does not apply: stop and
   ask the operator (a delegated worker reports `held`). Any other missing key
   keeps its default (see
   [Review wait defaults](policy-constants.md#review-wait-defaults)). Convert
   `reviewWait.quietWindow`, a duration of days, hours, and minutes such as
   `PT30M` or `P1DT2H`, to whole minutes (`quietWindowMinutes`). The defaults
   are `PT30M` (`PT0M` means no wait), and `[]` for `requestReviewers` and
   `expectedReviewers`. A `reviewWait` section with an invalid value or an
   unknown key counts as absent: use all three defaults. A **trusted marker
   actor** in steps 4 and 6 is the login this session is signed in as
   (`gh api user --jq .login`; none if that fails) or a login in that
   `trustedMarkerActors` list (none when the key is absent); a non-empty
   `IDD_TRUSTED_MARKER_ACTORS` environment variable replaces the list. See
   [Trusted marker actors](../.github/instructions/idd-overview-core.instructions.md#trusted-marker-actors).
2. **Head and head time.** One query returns the head SHA, the head commit's
   committer date, and the creation times of its check suites:

   ```sh
   gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){headRefOid commits(last:1){nodes{commit{oid committedDate checkSuites(first:100){nodes{createdAt}pageInfo{hasNextPage}}}}}}}}' -f o={owner} -f r={repo} -F n={pr-number}
   ```

   If `oid` differs from `headRefOid`, a push landed during the read: run the
   same query again. The head time is the earliest check-suite `createdAt`, or
   `committedDate` when the head has no check suite. With neither, it is
   unknown. If `hasNextPage` is true (more than 100 check suites), this
   procedure does not page that far: stop and ask the operator (a delegated
   worker reports `held`).

   If the query fails, run it once more as it is. If it fails again, run this
   smaller query, which leaves out the check suites, and take `committedDate`
   as the head time, as the helper does when its check-suite read fails (a
   token that cannot read check suites is refused that field; raised
   2026-12-26 in the review of PR `#5777`, issue `#5721`; preventive; no
   observed incident yet):

   ```sh
   gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){headRefOid commits(last:1){nodes{commit{oid committedDate}}}}}}' -f o={owner} -f r={repo} -F n={pr-number}
   ```

   The `oid` check applies to it too. If the smaller query fails as well, stop
   and ask the operator (a delegated worker reports `held`).
3. **Pending requests.** List the distinct logins (users and bots, not teams)
   with a pending review request. Read them with GraphQL, because
   `gh pr view --json reviewRequests` leaves bots such as Copilot out
   (observed 2026-12-26 in the review of PR `#5777`, issue `#5721`):

   ```sh
   gh api graphql -f query='query($o:String!,$r:String!,$n:Int!){repository(owner:$o,name:$r){pullRequest(number:$n){reviewRequests(first:100){nodes{requestedReviewer{... on User{login} ... on Bot{login} ... on Mannequin{login}}}}}}}' -f o={owner} -f r={repo} -F n={pr-number} --jq '[.data.repository.pullRequest.reviewRequests.nodes[].requestedReviewer.login // empty] | unique'
   ```

   The pending count is the length of that list. If the read fails, the count
   is unknown (`null`), which blocks an early exit.
4. **Reviews, threads, and comments.** Read all three:

   ```sh
   gh api --paginate repos/{owner}/{repo}/pulls/{pr-number}/reviews
   gh api --paginate repos/{owner}/{repo}/issues/{pr-number}/comments
   gh api graphql --paginate -f query='query($o:String!,$r:String!,$n:Int!,$endCursor:String){repository(owner:$o,name:$r){pullRequest(number:$n){reviewThreads(first:100,after:$endCursor){nodes{isResolved comments(first:100){nodes{body createdAt updatedAt}pageInfo{hasNextPage}}}pageInfo{hasNextPage endCursor}}}}}' -f o={owner} -f r={repo} -F n={pr-number}
   ```

   Run each read as its own command and check its exit status. If any of the
   three exits non-zero, discard its output (`--paginate` prints the pages it
   already has before it fails, so partial output can look usable; raised
   2026-12-26 in the review of PR `#5777`, issue `#5721`; preventive; no
   observed incident yet) and accept no outcome: redo this step from its first
   read, and if a read still fails, stop and ask the operator (a delegated
   worker reports `held`).

   Keep a review only if it is a counted review above, using the same
   `markerPrefix` (the review-reply stamp is `<!-- {markerPrefix}-review-reply -->`,
   and a hidden IDD marker is any `<!-- {markerPrefix}-`). Decide the
   could-not-review exception by hand for a `COMMENTED` review only (an
   approval or a change request is always kept):
   - From a CodeRabbit login (`coderabbitai` or `coderabbitai[bot]`), a Codex
     login (`chatgpt-codex-connector` or `chatgpt-codex-connector[bot]`), or a
     Copilot login (below), drop a review that carries one of these notices:
     - a CodeRabbit marker comment such as `rate limited by coderabbit.ai`,
       `skip review by coderabbit.ai`, or `review paused by coderabbit.ai`, or
       a heading line `Review limit reached`, wherever it sits in the body
       outside code fences and inline code spans;
     - a body that is, as a whole, CodeRabbit's already-reviewed or
       rate-limited reply, or Codex's sentence about its usage limits for code
       reviews.

     This test is an approximation of the helper's wording match: if you
     cannot tell whether such a body is a notice, stop and ask the operator (a
     delegated worker reports `held`).
   - Then, from a Copilot login (`copilot`, `copilot-pull-request-reviewer`,
     or `copilot-pull-request-reviewer[bot]`, any case), keep it only when a
     line outside code fences and inline code spans starts with
     `<!-- ccr-overview-v2 -->`, or when it is a legacy overview (it opens
     with `## Pull request overview`, holds a `<details>` block whose summary
     is `Review details` or `Pull request overview`, or holds
     `<summary>Suppressed comments (N)</summary>`). Drop every other one; that
     includes the error notice, which begins "Copilot encountered an error",
     and the decline notice, which begins "Copilot wasn't able to review any
     files".
   - From any other login, keep it, even when it quotes a notice.

   Keep a thread comment
   or a pull request comment unless its body carries that stamp or marker. Also
   drop, from the pull request comments only, the trusted agent operational
   comments that E1 excludes (a listed prefix or a live-status digest, written
   by a trusted marker actor; see
   [the E1 snapshot](../.github/instructions/idd-review-snapshot.instructions.md)).
   A thread is unresolved when its `isResolved` is not `true`. If a thread's
   `hasNextPage` is true (more than 100 comments), stop and ask the operator
   as in step 2.
5. **Values.** Compare logins as in [Requesting reviews](#requesting-reviews).
   `reviewersOnHead` is the login of each kept review whose `commit_id` is the
   head SHA. `missingReviewers` is each `expectedReviewers` login, plus each
   login with a kept review on an earlier commit, that is not in
   `reviewersOnHead`. `anchorAt` is the latest of: every kept review's
   `submitted_at` (on any commit), every kept comment's creation and update
   times (`created_at` and `updated_at` for pull request comments, `createdAt`
   and `updatedAt` for thread comments), and the head time. `quietUntil` is
   `anchorAt` plus `quietWindowMinutes`. With no known time, `quietUntil` is
   `null` and the outcome is never `QUIET_ELAPSED`.
6. **Skip reply.** Search the pull request comments of step 4 before step 4
   drops any. The wait is skipped only for a head named by a comment whose
   body is exactly the `review-wait-skip:` line below (the full
   40-character SHA and a UTC time), written by a trusted marker actor and
   never edited (its `updated_at` equals its `created_at`; a minimized comment
   fails this test too, which only lengthens the wait). When the operator
   replies `skip wait` as the [Skip offer](#skip-offer) describes, run the
   claim revalidation gate, then (only while the head still equals the
   recorded SHA; otherwise post nothing) post that line for the recorded SHA
   in place of the `post-idd-marker` command, and redo steps 4 to 7:

   ```sh
   gh pr comment {pr-number} -R {owner}/{repo} --body "review-wait-skip: {agent-id} {recorded-sha} $(date -u +%Y-%m-%dT%H:%M:%SZ)"
   ```

7. **Outcome.** Take the first row of the [Outcome](#outcome) table that holds,
   from the top: `SKIPPED` when step 6 finds a comment for this head;
   `EARLY_EXIT` when `reviewersOnHead` is not empty, `missingReviewers` is
   empty, the pending count is 0, and no thread is unresolved;
   `QUIET_ELAPSED` when the current UTC time
   (`date -u +%Y-%m-%dT%H:%M:%SZ`) is at or after `quietUntil`; otherwise
   `WAIT`. Before you accept the outcome, read the head SHA and the base
   branch again:

   ```sh
   gh api repos/{owner}/{repo}/pulls/{pr-number} --jq '.head.sha, .base.ref'
   ```

   It prints two lines. If that read fails, accept no outcome: read once more,
   and if it fails again, stop and ask the operator (a delegated worker
   reports `held`). If the base branch is not the one from step 1, start over
   at step 1; otherwise, if the head is not the SHA from step 2, start over at
   step 2. Everything else in
   this profile reads the values from these steps instead of the helper's
   `reviewWait`. F2 takes its review-wait result from a fresh run of them:
   `SKIPPED`, `EARLY_EXIT`, and `QUIET_ELAPSED` satisfy it, and `WAIT` blocks
   it. F3 reads the same values, in its advisory state revalidation and in its
   gate checklist: with no helper runtime, a fresh run of these steps is its
   `reviewWait` object, and a stop in these steps is its stop-and-ask.

### Skip offer

Offer the skip only in a session that can wait for and receive a same-run
operator reply (not **unattended** in the Discover sense). Never offer it
from a delegated worker, an orchestrator child, or a Lite session.

Offer it once per head, at the first `WAIT` read at which CI is green,
`git rev-parse HEAD` equals the pull request head, no review thread is
unresolved, and every review so far is triaged. Record that full head SHA and
send one chat message:

> Reply `skip wait` to end the review wait for `{short-sha}` now; otherwise it
> ends at {quietUntil}, or later if new review activity arrives, and no reply
> is needed. The review wait is the pause that gives reviewers time to post.
> Skipping saves that time but may leave a late review on this head unseen. CI
> is green on `{short-sha}`, the local HEAD equals the PR HEAD, and every
> review so far is triaged.

Write `unknown` for {quietUntil} when it is `null`. Then keep waiting as above.
The offer changes nothing by itself. If the operator's reply `skip wait` arrives
in this session while the pull request head still equals the recorded SHA, run
the claim revalidation gate, then run the profile-selected `post-idd-marker`
command with `--type review-wait-skip --target pr {pr-number} --agent-id
{agent-id} --head-sha {recorded-sha} --timestamp {now} --apply`. With the
vendored-node helper profile that is the command below; other profiles resolve
the command as `docs/idd-helper-scripts.md` describes. With `helperRuntime`
absent, post the comment as step 6 of the
[Helper-free procedure](#helper-free-procedure) says.

```sh
node scripts/post-idd-marker.mjs --type review-wait-skip --target pr {pr-number} --agent-id {agent-id} --head-sha {recorded-sha} --timestamp "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --apply
```

Pass the recorded SHA, never the pull request's current head: the marker must
name the head the operator was shown. Then run the helper again (or redo steps
4 to 7 of the helper-free procedure); the outcome is `SKIPPED` for that head
only. If the head has moved, post nothing; the new head gets its own offer.
With one write account, the marker records the opt-in but does not prove who
gave it.

## PR Review Profile Edit Surfaces

Use this checklist when a repository records a PR review profile during
onboarding or changes it later. The checklist is the review-policy
contract: the selected profile is not complete until the repository has
recorded the decision, updated the matching phase behavior, and captured
verification evidence.

Apply these shared checks for every profile:

- Record the selected PR review profile in repository documentation that
  future IDD sessions read.
- Record the review-thread resolution profile separately; it is not
  implied by the PR review profile.
- When maintaining the idd-skill source repository, keep source docs and
  exported template docs in sync; when adopting this template, keep
  copied docs and local onboarding notes in sync.
- Run the repository's documented validation commands after editing
  docs or phase instructions.

### `quiet-window` Edit Surface

Use the distributed template behavior when reviews may come from any bot or
person.

- Documentation: record that the repository uses `quiet-window`.
- Phase instructions: no edits. The imported phase files route to
  [Quiet-Window Profile](#quiet-window-profile) when `reviewPolicy` is
  `quiet-window`.
- Policy values: set `"reviewPolicy": "quiet-window"`, and record whether the
  repository keeps or tunes the `reviewWait` keys listed in
  [IDD policy constants](policy-constants.md#review-wait-defaults).
- Verification evidence: confirm that a pull request reaches F2 with no
  `review-quiet-window` blocker once the quiet window has elapsed.

### `copilot-advisory` Edit Surface

Use the Copilot advisory behavior when Copilot advisory review is available
and desired.

- Documentation: record that the repository uses `copilot-advisory`, and set
  `reviewPolicy` to that value in `.github/idd/config.json`.
- Phase instructions: keep
  `.github/instructions/idd-advisory-wait.instructions.md`,
  `.github/instructions/idd-review-fix.instructions.md`,
  `.github/instructions/idd-pre-merge.instructions.md`,
  `.github/instructions/idd-merge.instructions.md`,
  `.github/instructions/idd-review-snapshot.instructions.md`, and
  `.github/instructions/idd-review-triage.instructions.md` aligned with
  the imported phase files.
- Policy values: record whether the repository keeps or customizes the
  advisory wait and request-cap defaults listed in
  [IDD policy constants](policy-constants.md).
- Verification evidence: confirm that Copilot can be requested or
  observed on a PR and that the E14/F2/F3 advisory wait paths still name
  Copilot intentionally.

### `human-required` Edit Surface

Use this profile when a maintainer, CODEOWNER, or required reviewer is
the authoritative review gate.

- Documentation: record the human review authority, required reviewer
  source, and branch protection or CODEOWNERS rule that enforces it.
- `.github/instructions/idd-review-fix.instructions.md`: remove the E14
  Copilot re-review request and wait path, or replace it with a
  human-review handoff that cannot be mistaken for an advisory bot wait.
- `.github/instructions/idd-advisory-wait.instructions.md`: mark the
  Copilot advisory wait helper unused by this profile, or remove local
  references to it from the customized phase flow.
- `.github/instructions/idd-pre-merge.instructions.md`: make required
  human approval, branch protection, unresolved conversations, CI,
  freshness, and claim evidence the F2 gate.
- `.github/instructions/idd-merge.instructions.md`: remove final
  Copilot advisory rechecks while keeping CI, claim, freshness, required
  review, and unresolved-thread checks.
- `.github/instructions/idd-review-snapshot.instructions.md` and
  `.github/instructions/idd-review-triage.instructions.md`: keep human
  comments in the review universe and remove assumptions that Copilot
  advisory PATH B items must appear.
- `.github/idd/config.json`: set `reviewPolicy` to `human-required`.
  Do not register `idd-advisory-convergence` as a required check
  unless this policy actually wants an advisory-bot gate.
- Repository settings: configure CODEOWNERS, required reviews, or branch
  protection outside IDD.
- Verification evidence: capture a dry-run or PR-state example showing
  that a PR without required human approval cannot proceed to merge.

### `no-advisory` Edit Surface

Use this profile only when the repository intentionally relies on CI,
branch protection, and any human review rules configured outside IDD.

- Documentation: record that no advisory reviewer is requested or waited
  on, and confirm that this does not weaken an existing required-review
  policy.
- `.github/instructions/idd-review-fix.instructions.md`: remove the E14
  advisory request and wait path.
- `.github/instructions/idd-advisory-wait.instructions.md`: mark the
  advisory wait helper unused by this profile, or remove local
  references to it from the customized phase flow.
- `.github/idd/config.json`: set `reviewPolicy` to `no-advisory`.
  Do not register `idd-advisory-convergence` as a required check
  unless this policy actually wants an advisory-bot gate.
- `docs/idd-advisory-wait-shell-fallback.md`: mark the doc unused by
  this profile, or remove local references to it, matching the
  `idd-advisory-wait.instructions.md` disposition above.
- `.github/instructions/idd-pre-merge.instructions.md`: gate on CI,
  branch protection, unresolved conversations, freshness, and claim
  evidence without requiring an advisory reviewer.
- `.github/instructions/idd-merge.instructions.md`: remove final
  advisory rechecks while keeping the other F3 safety gates.
- `.github/instructions/idd-review-snapshot.instructions.md` and
  `.github/instructions/idd-review-triage.instructions.md`: keep human
  comments in scope and remove advisory-only PATH B requirements.
- Verification evidence: capture a PR-state example showing that the
  workflow no longer requests or waits for an advisory reviewer, while
  CI and branch protection remain merge gates.

### `external-bot` Edit Surface

Use this profile when a named non-Copilot bot supplies the advisory
signal.

- Documentation: record the bot actor, how the bot is requested, the
  current-head coverage signal, completion or skipped state, timeout
  policy, and unavailable-state recovery path.
- `.github/instructions/idd-advisory-wait.instructions.md`: replace
  Copilot-specific fetch, request, pending, recovery, and wait logic with
  the external bot's equivalent signals.
- `.github/instructions/idd-review-fix.instructions.md`: request the
  external bot after review-fix pushes, or document why an outside
  system requests it.
- `.github/instructions/idd-pre-merge.instructions.md`: replace Copilot
  advisory checks with the external bot gate for the current PR head.
- `.github/instructions/idd-merge.instructions.md`: repeat the external
  bot freshness gate immediately before merge.
- `.github/instructions/idd-review-snapshot.instructions.md` and
  `.github/instructions/idd-review-triage.instructions.md`: define which
  bot comments are PATH A, which are PATH B, and how blocked or
  unavailable bot states are surfaced.
- Verification evidence: capture a PR-state example showing the bot
  reviewed the current head and that stale, missing, or unavailable bot
  state blocks or holds according to the recorded policy.

## Hybrid review-reply identity (shipped)

These rules are the landed contract after the hybrid review-reply
roadmap siblings (`#2135`, `#2136`, `#2137`, `#2139`). They are
present-tense operator and phase behavior, not a current-state hazard
warning.

- **IDD-originated reply identity.** An IDD disposition or E13 reply
  starts with the visible `**Accepted**` / `**Rejected**` (or
  `**Awaiting maintainer decision**`) prefix. After the visible
  disposition body it carries the prefix-aware HTML-comment stamp
  `<!-- {markerPrefix}-review-reply -->` (default `idd-skill`).
  Helpers such as `resolve-review-thread --apply` and
  `disposition-non-review-notices --apply` inject the stamp. A
  manual `gh api` JSON body must append it. The stamp is utterance
  identity. It is **not** the E1 `review-watermark` snapshot marker
  (`<!-- review-watermark: … -->`), which records activity-universe
  counts and never substitutes for a disposition.
- **Unmarked human replies.** On a **human-authored** review thread,
  an unmarked human reply (no stamp, no `**Accepted**` prefix) is
  presence-only: a reply exists, so the thread is not
  `unresolved-without-fresh-disposition` solely for lacking
  `**Accepted**`. That rule does not license the owning session to
  post bare prose on its own items.
- **Advisory-bot threads still need an IDD disposition.** A Copilot
  or configured-advisory-bot thread still requires a stamped or
  legacy trusted IDD disposition, or resolution for
  `advisory-convergence` Clause 2. The stamp only counts when its
  author is also a trusted marker actor or IDD agent login -- it is
  utterance identity among already-trusted accounts, never an
  independent trust signal, so a stamped reply from any other account
  is ordinary external feedback, not a disposition. An unmarked human
  `ok` does not clear those threads either.
- **A pending decision is not a disposition.** A reply that carries
  `**Awaiting maintainer decision**` at the start of a top-level line
  outside a code region or an HTML comment or block does not clear a
  Copilot or configured-advisory-bot thread, even when it opens with
  `**Accepted**` or `**Rejected**`. The thread
  stays blocking until a settled reply follows it. Observed 2026-10-14 on
  PR `#4271` (issue `#4244`): a stamped `**Accepted**` reply that left a
  forged-receipt question to the maintainer counted as settled.
- **Required-check trigger.** The required
  `idd-advisory-convergence` job is **not** created by an unmarked
  human `pull_request_review_comment`. IDD-originated comments
  (disposition prefix, reply-identity stamp, or an operational
  marker the check already honors) refresh the existing HEAD run
  from the companion `idd-advisory-convergence-comment.yml`
  workflow. Ordinary human prose does not create or cancel the
  required check.
- **`reviewPolicy`.** `quiet-window`, `human-required`, and
  `no-advisory` make `advisory-convergence` `not_applicable` (ready
  without Copilot clauses). `copilot-advisory`, `external-bot`, absent,
  or an invalid value keep today's primary-bot applicability. Do not
  register the check as required unless the chosen policy actually
  wants an advisory-bot gate.

Phase files that tell an agent to post a disposition name the stamp
on both the helper path and the manual `gh api` path:
`idd-review-triage.instructions.md` (E6) and
`idd-review-fix.instructions.md` (E13). F2 evaluation of unmarked
human vs Copilot threads lives in
`idd-pre-merge.instructions.md`.

## Review Thread Resolution Profiles

Review-thread resolution is a separate policy from who reviews the PR.
The distributed default is `fast-agent-resolve`: after an agent accepts
and fixes feedback, rejects it with a recorded rationale, or handles PATH
B advisory feedback, the agent may resolve the associated thread. This
means "the agent acted on the thread," not "the reviewer agreed."

Repositories that use a different review culture can choose a stricter
profile during onboarding:

| Profile                   | Use when                                                                                  | Agent may resolve                                                                                      | Merge consequence                                                                                           |
| ------------------------- | ----------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------- |
| `fast-agent-resolve`      | The repository wants the distributed default and values a fast agent-managed review loop. | Human and bot threads after accepted fixes, rejected rationales, or PATH B advisory handling.          | F2/F3 may proceed once remaining unresolved threads are either resolved or classified as awaiting reviewer. |
| `hybrid-reviewer-ack`     | Human reviewers expect to confirm human-thread fixes, but bot/advisory threads can close. | Bot/advisory threads; human threads only after reviewer or maintainer acknowledgement.                 | F2/F3 must hold human review threads open until acknowledgement appears and branch protection is satisfied. |
| `strict-reviewer-resolve` | The team treats thread resolution as reviewer-owned.                                      | No human threads; optionally no bot threads unless the repository documents that exception separately. | F2/F3 must wait for reviewer or maintainer resolution before merge.                                         |

Changing away from `fast-agent-resolve` is a workflow change. Update
these files together with the recorded profile decision:

- `.github/instructions/idd-review-triage.instructions.md`: adjust E6
  thread-resolution behavior after PATH A and PATH B dispositions, and
  E7 verification so stricter profiles do not require the fast default.
- `.github/instructions/idd-review-snapshot.instructions.md`: adjust E1
  awaiting-reviewer filtering when human threads must remain visible
  until reviewer acknowledgement.
- `.github/instructions/idd-review-fix.instructions.md`: adjust E13
  resolution after accepted feedback fixes.
- `.github/instructions/idd-pre-merge.instructions.md`: adjust F2
  unresolved-thread handling and awaiting-reviewer exclusions.
- `.github/instructions/idd-merge.instructions.md`: adjust F3
  conversation-resolution fallback behavior.
- Repository settings: confirm whether branch protection requires
  conversation resolution, because that setting can make unresolved
  acknowledged threads block regardless of the selected profile.
- The [needs-decision deferral](#needs-decision-deferral) section below:
  its record step resolves a deferred thread only as the selected profile
  allows, so keep that step consistent with the recorded profile decision.

## Needs-decision deferral

This section is the full rule for the needs-decision route. Where review
triage and review-fix stop for a person today, a session may instead
defer a finding that needs a person's judgment to a follow-up issue and
keep the pull request moving, when merging the pull request as it stands
is safe. The instruction files carry only a short pointer at each stop,
and each pointer ends with the existing stop, so a session that does not
read this section behaves as it did before the route existed. The
decision record is in the
[design rationale](idd-design-rationale.md#needs-decision-deferral-of-review-findings-kurone-kitoidd-skill3776).

**Switch.** The route applies only while the resolved
`critiqueLoop.deferNeedsDecision` is `"on"`, which is the default. The
[customization guide](customization.md) states the resolution rule. A
value of `"off"`, or any other value that rule does not honor, restores
every stop below exactly as it stands.

**Stop sites.** The route can replace these stops, and no others:

- **S1, E5 judgment.**
  `.github/instructions/idd-review-triage.instructions.md`, E5: an
  inconclusive item from an actor without standing is routed to the
  `Awaiting maintainer decision` hold. Standing means CODEOWNER, required
  reviewer, Triage, Write, Maintain or Admin, the actor-permission cap's
  set. E5 is also where a session unsure of a disposition would ask the
  operator on the spot. A critique-pass finding that is inconclusive
  stays under the cap and is Rejected with a reasoned reply, so that
  finding is never held.
- **S2, E6 "Exception".**
  `.github/instructions/idd-review-triage.instructions.md`, E6: a
  CODEOWNER or required-reviewer source, and any inconclusive item, gets
  that hold.
- **S3, E10 hold.**
  `.github/instructions/idd-review-fix.instructions.md`, convergence
  guardrails: the no-progress hold, and the sentence that unresolved High
  or Medium findings remain blockers until fixed or explicitly
  redirected by a maintainer.
- **S4, Tier 2 and Tier 3.**
  `.github/instructions/idd-review-fix.instructions.md`: each tier ends
  in a stop for a person to decide.

**When it applies.** The route is available only when the session would
otherwise hold for a person or ask the operator at S1, S2, S3 or S4, and
every outstanding finding in that stop comes from an advisory bot, a
critique pass, or a person holding none of the standing above, or is an
E5 inconclusive item from such a source. If any outstanding finding in a
stop comes from another source, the stop holds as it does today.

**What counts.** At S1 and S2, a verified-true finding with one
reasonable resolution, or with alternatives equivalent in observable
behavior, is Accepted and fixed, as today. Defer only when two or more
materially different resolutions exist that the claimed issue's
acceptance criteria and the repository evidence do not rank, or when the
claim cannot be verified because the check it needs has no route in E5's
Verify-before-accept. A verified-true finding that an acceptance
criterion of the claimed issue is unmet, or that reports a regression
this pull request introduced, is Accepted and fixed and is never
deferred: conditions (a) and (b) of the E5 Defer rule's adopt-now test
still apply. At S3 and S4 the stop itself is the trigger, because the
loop cannot land the fix. There the stop test below alone decides and the
S1 and S2 carve-out in this paragraph does not apply, since Tier 3's
open-ended gaps are the acceptance criterion itself and may be deferred.
Below the review-count cap, the rule above holds as written. At or above
the cap (`critiqueLoop.deferAllAfterRounds`), under `severity-tiered` without
`--lite`, a non-safety finding of an unmet criterion or a regression defers
through the cap, as the [Review-count cap](#wave-gradient-urgency-defer)
paragraph states. The cap does not move a needs-decision item off this
route, so the never-bundled rule above still applies to it.

**Stop test.** Judge it assuming the finding is correct. Hold, as today
(the existing hold comment and its resume condition, and the
needs-decision claim release in
`.github/instructions/idd-overview-appendix.instructions.md` when no
session-side action remains), when merging the pull request as
it stands would:

1. leave the development branch's CI red or the pull request unmergeable;
2. leave the defect the finding describes in claim, lock, merge-gate,
   security or secret-handling, or data-destroying code or behavior, of
   the loop or of the project;
3. ship an instruction or helper contradiction that would misguide the
   next session's agent; or
4. be impossible to reverse in a follow-up pull request.

Otherwise defer.

**The deferral.** File one follow-up per distinct decision. Items that
share one question share one follow-up, and a needs-decision item is
never bundled with round-count or urgency deferrals. File it through the
`issue-authoring` skill with the defer-source value
`review-needs-decision` (the marker is
`<!-- {markerPrefix}-authoring-defer-source: review-needs-decision -->`),
in the shape that skill's contract specifies. For Tier 2, Tier 3 and E10
the decision asked is concrete: accept the residual as a known
limitation, or schedule the work. A Tier 2 deferral keeps the required
behavior in place and ends only the stop. When the finding could not be
verified, the reply names the unavailable check and the follow-up records
the claim as unverified, so a valid high-severity report is never
silently resolved.

**Records.** A finding on a review thread gets the reply below, with the
reply stamp described under "Hybrid review-reply identity" above, and
then the thread is resolved (reply first, as `resolve-review-thread`
does) only as the selected review-thread resolution profile allows. Where
the profile does not allow resolving, the thread stays unresolved and F2
holds it as that profile already does, so the stop stays in effect. A
regular comment gets the reply only, as E6 says. A finding with no
thread, such as an E10 critique-pass finding, needs no reply. For every
deferral the pull request body's follow-up section names the follow-up,
edited under E12's PR-body safeguards, as the record a person
merging will read; the F3 gate counts the follow-up when text on the pull
request names it, such as the body or a non-operational comment. No
helper checks that the body's follow-up section lists every deferral.

```text
**Rejected** — deferred to follow-up issue #<n> (needs-decision; <check or choice that is open>): <reason>
```

**Cap.** The fourth distinct follow-up filed from one pull request holds
as it does today. A reply that reuses an existing follow-up does not
count, and the count is read from the pull request body's follow-up
section, also after a crash-resume. This bounds over-deferral by a weak
model and the backlog F3 searches (preventive; no observed incident yet).

**Resume.** At S1 and S2 the deferral is one more Reject inside the
triage pass: finish the remaining E5 decisions and E6 replies, then E7
and E8, as after any other Reject. At S3 and S4, continue at E11 after
the record: E11 checks the live PR target and may merge it when behind
before E12 pushes the pending fixes and sync together. An E10 or Tier stop
can leave unpushed E9 commits. Deferred
findings leave the E10 same-findings comparison. After a Tier 3
deferral, all outstanding gaps go in one follow-up and further findings
of the same domain reuse it.

**Recurrence.** First read this pull request's body follow-up section and
its earlier replies for a follow-up naming the same finding: the same
file area and substantive claim, as the resolved-thread duplicate
pre-check defines it, or the same source comment. Then, because search
indexing can lag, search open issues whose body carries the
`review-needs-decision` marker and a sole `Refs` line naming the claimed
issue, and that cite the same finding. On a match, reuse it; a
crash-resume does the same, and appends the new thread link to the
follow-up as a comment. A follow-up that is already closed means the
decision was made, so the finding is judged afresh. F3's follow-up search
fails closed at its result cap, which a growing backlog could reach
(preventive; no observed incident yet).

**Claimless.** A pull request with no claimed issue holds as it does
today, because the follow-up needs a `Refs` line and a `Blocked by` line
naming one.

**Precedence.** If the E5 Defer rule already defers an item, it goes to
that bundled follow-up and the route does not apply to it. For
needs-decision items only, this route wins over E4's "Accept forced",
E5's rule that a High item reaches Accepted only through
Verify-before-accept, that rule's exclusions for an item on the
awaiting-maintainer-decision hold and for an Accepted item mid-fix, and
its bundling sentence. E6's "Reject now but should do eventually" stays
for every other rejection. The route is a distinct rule, not a trigger of
the E5 Defer rule: that rule's other exclusions (PATH B, scope-fenced
items, and a CODEOWNER or required-reviewer source) stay, as "Not
covered" lists, and its two triggers are unchanged.

**Counting.** To count needs-decision deferrals alone, match the
`(needs-decision;` clause in replies or search for issues carrying the
marker. In the idd-skill source repository, `copilot-review-wave-audit`
counts the reply as an ordinary deferral.

**Not covered.** The route never applies to: a CODEOWNER or
required-reviewer source (and any person holding Triage, Write, Maintain
or Admin standing); `CHANGES_REQUESTED`; scope-fenced items; PATH B; the
F3 merge holds; the CI, E15, E11 and branch-sync holds that wait for an
operator. The lite profile's stops are also unchanged: the lite
review-fix file keeps its stop-and-ask bullet and its steps as they are,
because the lite profile never classifies or decides.

**After a person decides.** The follow-up follows the existing
needs-decision lifecycle: it waits under the needs-decision label
(`labels.needsDecisionLabelName`, default `status:needs-decision`) until
a person decides, and the decision is recorded on it. The needs-decision
issues kurone-kito/idd-skill#3708 and kurone-kito/idd-skill#3497 show its
shape.

**Replay table.** Each case below is walked through the text above.

| #   | Case                                                                                 | Outcome                                                                                      | Sentence applied                                   |
| --- | ------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------- | -------------------------------------------------- |
| 1   | A bot finding with two unranked resolutions                                          | Defers when the stop test clears                                                             | What counts, deferral condition                    |
| 2   | A verified-true bot finding with one resolution                                      | Accepted and fixed                                                                           | What counts, opening sentence                      |
| 3   | An inconclusive bot finding                                                          | Defers when the stop test clears; the reply names the unavailable check                      | What counts, unverifiable claim; The deferral      |
| 4   | An inconclusive critique-pass finding                                                | Stays Rejected with a reasoned reply                                                         | Stop sites, S1                                     |
| 5   | A CODEOWNER thread                                                                   | Keeps the hold                                                                               | When it applies; Not covered                       |
| 6   | An inconclusive item from a Write-standing collaborator                              | Keeps the E6 hold, no deferral                                                               | When it applies; Not covered                       |
| 7   | A thread from a person without standing, with two unranked resolutions               | Defers when the stop test clears: reply, then resolve only where the selected profile allows | What counts, deferral condition; Records           |
| 8   | A `CHANGES_REQUESTED` review                                                         | Keeps its path                                                                               | Not covered                                        |
| 9   | A Tier 2 stop whose stop test clears                                                 | Defers                                                                                       | Stop test; The deferral                            |
| 10  | A Tier 3 stop whose stop test clears, including a gap that is itself a criterion     | Defers; holds if the merged branch would be red                                              | What counts, S3 and S4 sentence; Stop test, item 1 |
| 11  | An E10 no-progress hold whose stop test clears                                       | Defers                                                                                       | Stop test                                          |
| 12  | `"off"` and `"OFF"` for the switch                                                   | Every stop is restored                                                                       | Switch                                             |
| 13  | An unverifiable High-severity security claim                                         | Holds                                                                                        | Stop test, item 2                                  |
| 14  | A finding whose defect is an instruction contradiction that would misguide the agent | Holds                                                                                        | Stop test, item 3                                  |
| 15  | A finding whose merge as it stands would be irreversible in a follow-up pull request | Holds                                                                                        | Stop test, item 4                                  |
| 16  | At S1 or S2, a verified-true finding that an acceptance criterion is unmet           | Accepted and fixed, never deferred below the review-count cap                                | What counts, conditions (a) and (b)                |
| 17  | A stop whose outstanding findings include a CODEOWNER's                              | Holds                                                                                        | When it applies                                    |
| 18  | The fourth distinct follow-up on one pull request                                    | Holds                                                                                        | Cap                                                |
| 19  | A claimless pull request                                                             | Holds                                                                                        | Claimless                                          |

## Wave-gradient urgency defer

This section is the full rule for the wave gradient, enabled by default for
`critiqueLoop.deferByUrgency: "severity-tiered"`. Before the gradient, the
matrix there was the same at every review wave. Only the separate
round-count trigger, `critiqueLoop.deferAfterRounds`, depended on the
wave, and it covered Low-severity items only, so Medium and High findings
got no relief however many waves a pull request drew. The gradient
relaxes the matrix in at most two steps as the pull request's review
count grows. The
review-triage file carries only a short pointer, so a session that does
not read this section behaves as it did before the gradient existed,
except that a valid `deferAllAfterRounds` also applies the cap that the
triage bullet states. The distributed defaults are
`deferRelaxAtRounds: [4]` and `deferAllAfterRounds: 5`; an omitted key
keeps its default, and JSON `null` explicitly disables either field. With
both fields disabled, the matrix behaves as it did before the gradient
existed. The decision
record is in the
[design rationale](idd-design-rationale.md#wave-gradient-urgency-defer-kurone-kitoidd-skill3796).

**Switch.** The gradient applies only while `critiqueLoop.deferByUrgency`
is `"severity-tiered"` and `critiqueLoop.deferRelaxAtRounds` holds one or
two strictly ascending positive integers. The distributed default is
`[4]`; an omitted key uses that default, and JSON `null` explicitly
disables the gradient. An explicit `[]` fails schema validation. Any
other invalid value also means off: more than two entries, entries that
are not strictly ascending integers of at least 1, or a different type.
Off means step 0 for every pull request. The
[customization guide](customization.md) states the rule, and the lite
profile does not apply the gradient.

**Count and step.** The count is the pull request's total, paginated
`copilot-pull-request-reviewer[bot]` review count, PR-wide and not scoped
to one claim: the same count `critiqueLoop.deferAfterRounds` uses. Under
`reviewPolicy: quiet-window`, the count covers counted reviews from any
login instead. A pull request's relax step is the number of configured
thresholds that are less than or equal to that count. With the
distributed default `[4]`, counts 1 to 3 give step 0, and count 4 onward
gives step 1.

**Ceilings.** Each step raises the highest urgency at which an
eligibility tier may still defer. Urgency is ordered `very-low` < `low`
< `medium` < `high`, and `high` in a cell means every scored urgency. The
eligibility tier is the higher of the E4 severity and Copilot's label,
and an unknown E4 severity counts as Medium, as in the E5 Defer rule.

| Eligibility tier | Step 0 (the rule without the gradient) | Step 1 | Step 2   |
| ---------------- | -------------------------------------- | ------ | -------- |
| Low              | `high`                                 | `high` | `high`   |
| Medium           | `medium`                               | `high` | `high`   |
| High             | `very-low`                             | `low`  | `medium` |

An unscored urgency never defers at any step. Every existing exclusion
stays in force at every step: PATH B, a scope-fenced item, a CODEOWNER or
required-reviewer item, an item in the maintainer-decision hold, and an
Accepted item mid-fix. Validity and the E4 severity are still judged
first, and a false claim is Rejected, not deferred.

**Never deferred from step 1, below the cap.** From step 1 on, a
High-tier finding of
`high` urgency never defers, and neither does a finding of the safety
class. At or above the review-count cap, a High-tier finding of `high`
urgency defers unless it is safety class or an exclusion in the
Review-count cap paragraph holds. The ceilings already exclude the first
at every step below the cap, and it is
named here because below the cap the final step must never defer it.
The safety class
is a finding that, assuming it is correct and merging the pull request as
it stands, would hit item 1, 2 or 4 of the numbered stop test in
[Needs-decision deferral](#needs-decision-deferral): the CI-or-unmergeable
item, the claim, lock, merge-gate, security, secret-handling or
data-destroying item, and the irreversible-by-follow-up item. Item 3, the
instruction or helper contradiction, is deliberately not part of this
class, because most findings in an instruction repository would match it
and the gradient would never act. The safety class applies whatever
`critiqueLoop.deferNeedsDecision` is set to. These rules govern the
`deferByUrgency` trigger only; the separate trigger
`critiqueLoop.deferAfterRounds` is unchanged.

**Step 0 is unchanged.** Below the review-count cap, the exclusion above
starts at step 1, not at step
0: at step 0 the rule is exactly the rule without the gradient, so a
safety-class Low-tier finding still defers at step 0 as it does today,
and a pull request whose field is absent changes nothing. At or above the
review-count cap, a safety-class finding never defers at step 0 either.
The consequence
to keep in mind is that from step 1 on, a Medium-tier finding of `high`
urgency that rests on adopt-now condition (a), (b) or (c) but is not
safety class defers to the bundled follow-up. Below the review-count cap,
at any step under
`"severity-tiered"`, the agent reports adopt-now condition (d) with
`resolve-review-thread --adopt-now`, which turns a `defer` verdict into
`keep`; the helper refuses the flag when `critiqueLoop.deferByUrgency` is
not `"severity-tiered"`, with `--path-b`, and when `--tier` or `--urgency`
is missing (see the Adopt-now rule under
[Triage record flags](idd-helper-scripts.md#triage-record-flags)).

**Reply and follow-up.** The reply keeps its form:
`**Rejected** — deferred to follow-up issue #<n> ({clause}): {reason}`.
Above step 0 the urgency clause gains a suffix, so a search of merged
pull requests can find gradient deferrals:
`urgency <level>; severity <tier>[, Copilot <label>]; step <k>`. The
follow-up uses the existing `review-fix-loop-cutoff` marker and the
bundling rule of the E5 Defer block.

**Converged extra step.** When the thresholds are set and valid, and
the advisory policy is `reviewPolicy` absent or `copilot-advisory`, E5
reads the profile-selected advisory-convergence command once per pass,
before disposing any item and before any E6 reply. The source
repository and the vendored-node profile run
`node scripts/advisory-convergence.mjs`. The package-manager profile
runs the `idd-advisory-convergence` bin, and the ephemeral-npx profile
runs an `npx` wrapper.
Pass `--pr` for the pull request and `--claim-issue` for the claimed
issue, and pass no `--assert`. Reuse that read on any later return to
E4-E6 in the same pass. The value is never carried across a push. Add
one step, capped at 2, only when `converged` equal to `true` and the
verdict's `prHeadSha` matches the `{head-SHA}` stored at E1 Step 1.
Every other result adds nothing, including an unavailable helper, a
non-zero exit, output that does not parse, a `converged` value that is
absent or not exactly `true`, a `prHeadSha` that differs from the
stored head, and a `reviewPolicy` other than absent or
`copilot-advisory`. With a one-threshold array such as `[4]`,
convergence reaches step 2, which is above that array's own final
step. The reply keeps `step <k>`, and only when convergence raised the
step it also carries `converged <short-sha>` (the first 7 hex digits
of `prHeadSha`).

**Review-count cap.** `critiqueLoop.deferAllAfterRounds` defaults to `5`,
an integer of at least 1. An omitted key keeps that default; JSON `null`
explicitly disables the cap, and an invalid value means off. The cap
compares the same PR-wide
Copilot review count that the relax step uses, at or above the value of
the field. Under `reviewPolicy: quiet-window`, the count covers counted
reviews from any login instead. It acts only under
`critiqueLoop.deferByUrgency`
`"severity-tiered"`, never with `--lite`, and it acts whether or not
`critiqueLoop.deferRelaxAtRounds` is set. At or above the cap, each
PATH A finding with a scored urgency and no block reason takes the
`defer` verdict at any relax step and any scored urgency. The exception
is a safety-class finding, which keeps at every step, including step 0.
The block reasons of the matrix keep their own verdicts: `path-b`,
`scope-fence`, `protected-authority`, `awaiting-maintainer-decision`,
`accepted-mid-fix`, and `unknown-urgency`. The cap takes precedence over
the step ceilings and the step rules of this section. It also ends the
adopt-now conversion: at or above the cap, adopt-now condition (d) no
longer turns a `defer` verdict into `keep`, so `--adopt-now` changes
nothing there. For condition (d), see the E5 Defer rule in the
[review triage instruction](../.github/instructions/idd-review-triage.instructions.md).

## What counts as a regression

Clause (a) of the adopt-now test in `idd-review-triage.instructions.md` uses
this definition. A regression is a behavior that the claimed issue's
acceptance criteria require to keep working. Where those criteria are silent
and the pull request does not intend to change the behavior, a regression is a
behavior of the merge base.

A pull request that narrows behavior or imports a release is treated
differently. A gap in the narrower behavior is a regression only when a stated
acceptance criterion enumerates the narrowed behavior.

Clauses (b) and (c) of the adopt-now test are unaffected by this definition:
an unmet acceptance criterion under (b), or a defect under (c), is adopt-now
whether or not it is a regression.

## Selection Checklist

Before considering onboarding complete, record the selected profile in
the target repository's local documentation or onboarding notes.

- Choose `quiet-window` (the distributed default) when reviews may come
  from any bot or person and the wait should end on a quiet window.
- Choose `copilot-advisory` when the GitHub Copilot advisory path is
  available and desired.
- Choose `human-required` when human approval is mandatory.
- Choose `no-advisory` only after confirming the repository accepts CI
  and branch protection as sufficient gates.
- Choose `external-bot` only after proving the bot's reviewer identity,
  current-head coverage signal, and wait/timeout behavior.
- For any profile other than `quiet-window` and `copilot-advisory`,
  apply the matching artifact from `profiles/` and record its
  verification evidence.
- Record the review-thread resolution profile separately. Keep
  `fast-agent-resolve` for the distributed default, or customize the
  phase files listed above before choosing `hybrid-reviewer-ack` or
  `strict-reviewer-resolve`.
- Complete the matching PR review profile edit-surface checklist before
  marking onboarding done. Documentation-only recording is sufficient
  only for `quiet-window` or `copilot-advisory` when the imported phase
  files remain unchanged.

Changing the profile is a workflow change, not only a documentation
change. Update the phase files that enforce review and merge behavior in
the same pull request as the profile decision.
