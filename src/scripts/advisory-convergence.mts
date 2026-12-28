#!/usr/bin/env node
// idd-generated-from: src/scripts/advisory-convergence.mts
//
// The scripts/advisory-convergence.mjs copy is generated from the .mts
// source named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.
//
// Read-only policy-engine helper (#1340): deterministically asserts whether
// the primary advisory bot's ("Copilot's") review has *converged* on the
// current PR HEAD -- see issue #1340 and roadmap #1342. This closes a gap
// where the existing evidence collectors (`pre-merge-readiness.mjs`,
// `review-disposition-verify.mjs`, `advisory-wait-state.mjs`) report JSON
// for the model to interpret, but no single helper asserts the invariant
// with a hard exit code.
//
// Reuse map (no duplicated review-parsing logic):
//   - `readAdvisoryPrimaryBotLogin` / `resolveAdvisoryPrimaryBotLogin` --
//     Copilot identity resolution.
//   - `resolveAdvisoryBotLogins`, `resolveTrustedMarkerActors` -- the same
//     trust/identity resolution every other helper uses.
//   - `resolveLatestCopilotReviewClause`, `fetchReviewsAndHeadCommit`,
//     `isVerifiedCopilotAuthor` (which itself reuses
//     `isCopilotReviewerLogin`'s login-string check) -- the latest-review
//     Clause 1 evidence, extracted to `review-clause.mts` (#1806) so
//     `rerun-advisory-convergence.mts` can reuse the exact same evidence
//     for its own live-coverage recovery signal, without importing this
//     whole file.
//   - `summarizeDispositionEvidenceForGate` -- reused UNFILTERED for
//     per-thread disposition-marker validity; this file only adds a thin
//     Copilot-authorship filter on top of its `missingThreads` output.
//   - `summarizeClaimValidation`, `summarizeExternalCheckWaivers` -- reused
//     verbatim for the deadline/waiver escape hatch, auto-discovering the
//     PR's linked issue exactly as `external-check-waiver.mts`'s own
//     `--apply` path already does, so no claim flag is required to call
//     this helper (`--pr <n> --assert` is sufficient -- see docs).
//   - `resolveCollaboratorMarkerTrust`, `isAuthorizedForcedHandoffActor`,
//     `operationalMarkerPrefix` -- reused, matching `pre-merge-readiness.mts`
//     exactly (#1344), to thread forced-handoff-aware claim resolution and
//     collaborator-marker trust into the same `summarizeClaimValidation`
//     call above, so this gate does not disagree with the sibling F2/F3
//     helpers when a repository opts into either (both stay no-ops
//     otherwise).
//
// This helper never mutates GitHub state: it only reads PR/review/thread/
// comment data and prints a verdict.
//
// #1511: bounded same-HEAD advisory reroll evidence. `itemCount` (Clause 1
// above) is a STATIC snapshot of the primary bot's review comment count at
// submission time -- rejecting/resolving those items in triage never
// changes it, so `converged` can stay false PERMANENTLY on a HEAD the bot
// has already reviewed, even once every one of its findings has a valid
// disposition. The `sameHeadReroll` field group below surfaces exactly
// when that residual is the ONLY thing blocking convergence, plus a
// bounded counter (backed by a distinct `advisory-reroll:` marker, kept
// separate from the advisory-wait `REQUEST_CAP`) so instructions (AW6 in
// idd-advisory-wait.instructions.md, invoked only from F2) can request a
// few fresh same-HEAD re-reviews before falling through to the existing
// deadline+waiver/hold backstop. This is PURELY ADDITIVE evidence:
// `converged`/`waived`/`ready` below are computed with ZERO reference to
// `sameHeadReroll.*` (see the tests asserting this), so the carve-out can
// never let the gate pass on anything other than the primary bot's own
// real signal -- it only tells a caller when requesting a reroll is safe
// and how much budget remains.
//
// #2015: bounded poll for the "not reviewed yet" race. The hosting
// workflow's `pull_request`/`pull_request_target` `synchronize` trigger
// fires the instant a push lands, well before the primary bot's own
// review typically lands (10-40s later) -- originally via the separate
// `pull_request_review` trigger the hosting workflow declared directly;
// #2764 Phase 1 moved that trigger to a companion workflow instead (a
// same-repository PR could otherwise edit the required workflow's own
// copy to control when its review-triggered run re-asserted), but the
// timing gap this poll exists for is unchanged, since the push-triggered
// run still starts immediately regardless of where the review's own
// signal now arrives from -- so a push that also needs a fresh review
// used to get asserted, and fail, before that review existed, costing an
// external rerun most of the time. The CLI entry point at the bottom of
// this file now runs through `runAdvisoryConvergenceWithPoll` instead of
// `runAdvisoryConvergence` directly: when (and ONLY when) the verdict's
// sole blocking reason is that the primary bot has not reviewed the PR AT
// ALL yet (`isSoleCopilotNotReviewedYetReason`), or is a stale head whose
// Copilot re-review was requested after the head commit (#3944,
// `isSoleStaleHeadCopilotReviewReason` plus the timeline check), it polls a
// bounded window (every
// `DEFAULT_COPILOT_REVIEW_POLL_INTERVAL_MS`, up to
// `DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS` total, 10 minutes since #3944,
// wall-clock bounded -- see `runAdvisoryConvergenceWithPoll`'s own doc
// comment) before its real assert-driven exit. Any other reason, including a
// stale head with no re-review request, an unresolved thread, an
// indeterminate claim scope, or an extra blocking reason, still fails
// immediately with no wait, exactly as before. This changes nothing about `--assert`'s exit-code
// contract, roadmap #1342's deterministic-convergence policy, or this
// check's required/fail-closed/non-bypassable nature: if the review still
// has not landed by the end of the window, or lands with outstanding
// items, the job fails exactly as it always has. See
// `runAdvisoryConvergenceWithPoll`'s own doc comment for a known residual
// (PR #2023 review): a review landing WHILE this poll is asleep can still
// need the pre-existing external-rerun recovery, via a different
// mechanism (this run gets cancelled by the hosting workflow's own
// concurrency group, not a plain immediate-assert failure) -- the poll's
// actual win is narrower than "never needs a rerun again."

import type { StdioOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';

import {
  advisoryWaitSectionIsValid,
  DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  DEFAULT_ADVISORY_CONVERGENCE_DEADLINE_MINUTES,
  DEFAULT_ADVISORY_PENDING_WINDOW_MINUTES,
  DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN,
  DEFAULT_ADVISORY_RECOVERY_CYCLE_CAP,
  DEFAULT_ADVISORY_SAME_HEAD_REROLL_CAP,
  DEFAULT_ADVISORY_TERMINAL_WINDOW_MINUTES,
  readAdvisoryConvergenceDeadlineMinutes,
  readAdvisoryPrimaryBotLogin,
  readAdvisoryRecoveryCycleCap,
  readAdvisorySameHeadRerollCap,
  readAdvisoryWaitPolicy,
  resolveEffectiveAdvisoryTerminalWindowMinutes,
  SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
} from './advisory-wait-policy.mts';
import type { CopilotRecoverySummary } from './advisory-wait-state.mts';
import { buildCopilotRecoverySummary } from './advisory-wait-state.mts';
import { parseCanonicalIntegerOrNull, parseCliArgs } from './cli-args.mts';
import type { CollaboratorPermissionCache } from './collaborator-permission.mts';
import { isAuthorizedForcedHandoffActor } from './collaborator-permission.mts';
import { citationBreakdown } from './copilot-review-body.mts';
import {
  type AuthorityEvidence,
  normalizeAuthorityEvidence,
  resolveCollaboratorAuthority,
} from './external-check-waiver.mts';
import { deriveGhHttpStatus } from './gh-http-status.mts';
import { isNotDispatchedRefusal } from './github-api-refusal.mts';
import type { HelperCliResult } from './helper-cli-runner.mts';
import {
  applyHelperCliOutcomeWhenDisabled,
  isHelperErrorEnvelopeEnabled,
  markCliUsageError,
  runHelperCli,
} from './helper-cli-runner.mts';
import { loadIddConfig } from './idd-config.mts';
import { crossCheckLowRiskTier, lowRiskTierHead } from './low-risk-tier.mts';
import {
  type ChangedFilesRecord,
  changedFilesBoundToHead,
  readChangedFilesForWindow,
} from './low-risk-tier-files.mts';
import {
  digestExternalCheckWaiverMarkerBody,
  isValidIsoTimestamp,
  NOW_FLAG_USAGE_MESSAGE,
  normalizeNowFlag,
  parseClaimComment,
  parseExternalCheckWaiverComment,
  parseForcedHandoffComment,
} from './marker-helpers.mts';
import {
  normalizePolicyConfig,
  parseIsoDurationToMs,
  resolveCollaboratorMarkerTrust,
} from './policy-helpers.mts';
import type {
  ExternalCheckWaiverAuthorityLookup,
  PrCommitPayload,
  PrLoopMembership,
} from './protocol-helpers.mts';
import {
  advisoryBotIdentityToken,
  attachReviewThreadCommentEditHistories,
  buildEffectiveTrustedMarkerLogins,
  classifyPrLoopMembership,
  computeCopilotPendingCoversHead,
  filterTrustedClaimFamilyEvents,
  findLastCopilotReviewCommit,
  hasTrustedReviewAckAfter,
  indexLatestGatingReviewsByAuthor,
  isCopilotPending,
  isDefaultCopilotPrimary,
  isTrustedThreadResolver,
  memoizeAuthorityLookup,
  normalizeTrustedMarkerLogins,
  operationalMarkerPrefix,
  readClaimStaleAgeMs,
  resolveAdvisoryBotLogins,
  resolveClaimPrFirstCommitAt,
  resolveClosingIssueNumbersForClassifier,
  resolveCopilotPendingChecked,
  resolvePrFirstCommitAt,
  resolveTrustedMarkerActors,
  selectAdvisoryThreadCommentIdsEditedAfterDisposition,
  summarizeClaimValidation,
  summarizeDispositionEvidenceForGate,
  summarizeExternalCheckWaivers,
} from './protocol-helpers.mts';
import {
  createGithubProviderAdapter,
  resolveCurrentGithubRepository,
} from './provider-adapter-github.mts';
import { evaluateProviderCapabilityOutcome } from './provider-contract.mts';
import {
  evaluateProviderOutageRelief,
  resolveProviderOutageDeclaration,
} from './provider-outage-declaration.mts';
import type {
  ProviderComment,
  ProviderPort,
  ProviderReviewThreadCommentEditHistory,
  ProviderReviewThreadWithAuthorType,
} from './provider-port.mts';
// #1806: the latest-review Clause 1 evidence (types + pure evaluator + the
// GraphQL fetch behind it) moved to `review-clause.mts` so
// `rerun-advisory-convergence.mts` can reuse the SAME evidence this gate
// uses, without importing this whole file's claim/waiver/disposition
// machinery. Re-imported here verbatim -- no behavior change to this file.
import type {
  AdvisoryConvergenceReviewClause,
  GhAuthorPayload,
  ReviewPayload,
} from './review-clause.mts';
import {
  countCitedItemDispositions,
  fetchHeadObservedAt,
  fetchReviewsAndHeadCommit,
  findLatestCopilotReviewIndex,
  isVerifiedCopilotAuthor,
  resolveLatestCopilotReviewClause,
} from './review-clause.mts';
import { loadJson, validateConfigSection } from './validate-schemas.mts';

/** The external-check-waiver selector this gate recognizes (documented in
 * docs/idd-helper-scripts.md and docs/policy-constants.md; #1341's required
 * check is expected to register under the same name). #1570: re-exported
 * from the shared `advisory-wait-policy.mts` constant (rather than declared
 * standalone) so `protocol-helpers.mts`'s `buildPreMergeReadinessSummary`
 * can filter terminal-unavailability waiver evidence by the identical
 * selector string without importing this module (which would create an
 * import cycle back through `advisory-wait-state.mts`). The exported name
 * and value are unchanged for existing consumers. */
export const ADVISORY_CONVERGENCE_CHECK_SELECTOR =
  DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR;

/** kurone-kito/idd-skill#2657: the committed allowlist of paths whose own
 * edit lets `idd-advisory-convergence.yml` auto-post a scoped
 * `self-referential-bootstrap-auto` waiver for the PR that edits them --
 * the narrow trigger set the Background section requires (an
 * import-derived set would auto-waive most PRs, since this gate's own
 * script transitively imports several of the most-edited files in the
 * repository). A hand-curated set, and exactly this SOURCE REPOSITORY's
 * own trigger set: this repository's own top-level
 * `.github/workflows/idd-advisory-convergence.yml` hardcodes these same
 * paths directly (its own checker files are these exact `.mts` sources,
 * regardless of its own configured `helperRuntime.profile`), and
 * {@link resolveSelfReferentialTriggerFiles} below returns this constant
 * only when `repositoryFullName` resolves to this repository. Every
 * other repository resolves a profile-derived set instead (Codex +
 * Copilot review, PR #2895): this repository's own `src/scripts/*.mts`
 * sources are never vended to a `vendored-node`/`package-manager`
 * adopter, so using this list unconditionally for the DISTRIBUTED
 * `idd-template/` copy left the mechanism both non-functional (a
 * genuine checker upgrade could never match a path that never exists in
 * the adopter's own checkout) and gameable (a PR could touch that
 * nonexistent path purely to satisfy the string match).
 * `marker-helpers.mts`/`protocol-helpers.mts`/`provider-adapter-github.mts`
 * joined this set across this same review (Codex, PR #2895):
 * `advisory-convergence.mts` directly imports the marker parser/renderer,
 * the waiver summarizer, and the `getWorkflowRun`/
 * `listChangeRequestChangedFiles` GitHub adapter calls the trust path
 * itself invokes, from these three files respectively -- a checker
 * repair isolated to any one of them (exactly what this PR's own
 * earlier commits did, across all three, to implement `run-id:` and the
 * independent allowlist check) must also be able to trigger this
 * bypass, or it recreates the very deadlock this mechanism exists to
 * solve. This is a deliberately bounded set of DIRECT, waiver-path-
 * specific dependencies, not every file `advisory-convergence.mts`
 * imports for its OTHER, unrelated verdict logic (deadline, terminal
 * state, disposition evidence, ...) -- `policy-helpers.mts` and
 * `collaborator-permission.mts` in particular are explicitly excluded,
 * per the issue's own background, as high-edit-contention files shared
 * by many unrelated consumers. Widening this set is a reviewed edit to
 * the constant, never automatic.
 *
 * `.github/idd/config.json` joined this set later still (Codex review,
 * PR #2895, round 10): this repository's own `ciGate`/`advisoryWait`
 * policy inputs live there too, same as for every other repository's
 * own profile-derived set below, and a repair to this repository's own
 * policy configuration deserves the same bootstrap this list already
 * grants its `.mts` sources.
 *
 * kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 9): being in
 * this allowlist does NOT mean every possible bug in these files can be
 * self-bootstrapped -- an inherent, narrow dead zone remains, and always
 * will, by the same trusted-checkout design this mechanism itself
 * depends on (both the posting job and this verdict job check out the
 * repository's default branch, never the PR head -- see the workflow's
 * own header comment for why: executing PR-controlled code with
 * `issues: write` would defeat the whole point of `pull_request_target`).
 * A bug specifically WITHIN the code that decides whether/how to invoke
 * `--auto-bootstrap` (`runExternalCheckWaiver`'s own auto-bootstrap
 * branches and `planExternalCheckWaiver`'s `autoBootstrap`-gated
 * checks, both in `external-check-waiver.mts`), the four Actions-API
 * methods the trust chain itself calls (`getWorkflowRun`,
 * `getWorkflowRunJobs`, `listWorkflowRunArtifacts`,
 * `listChangeRequestChangedFiles` in `provider-adapter-github.mts`), or
 * this file's own verification functions
 * ({@link verifySelfReferentialBootstrapWaiverRun},
 * {@link verifySelfReferentialBootstrapWaiverProvenance},
 * {@link verifySelfReferentialBootstrapWaiverArtifactBinding},
 * {@link resolveSelfReferentialTriggerFiles}, `autoWaiverValid`) cannot
 * be rescued by THIS mechanism, because the OLD, buggy version of
 * exactly that code is what would have to decide to trust the fix --
 * the same fixed point every self-hosting bootstrap has (compiling a
 * fixed compiler bug still needs the old, broken compiler for the first
 * build). Isolating marker emission into a smaller module would shrink
 * this dead zone, never eliminate it, and is out of scope here. The
 * REST of each listed file's surface (which is most of it -- each
 * implements far more than this one trust path) remains genuinely
 * bootstrappable exactly as advertised above. For the residual case,
 * this repository's existing `ciGate.externalCheckWaivers.mode:
 * "maintainer-authorized"` backstop (AGENTS.md's "Advisory-convergence
 * waiver backstop" bullet) is the documented human off-ramp for
 * precisely "the autonomous advisory-convergence loop cannot converge
 * on its own" -- not a gap this constant needs to also close.
 *
 * kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 16): a
 * SEPARATE, narrower residual gap in {@link verifySelfReferentialBootstrapWaiverRun}
 * itself -- its `run-id:` check proves only that the CITED run has the
 * right path/head-sha/repository/event, never that the cited run is the
 * one that actually POSTED this specific comment. A same-repository
 * `pull_request`-triggered workflow with `issues: write` (the same actor
 * this file's own comments already assume can post arbitrary
 * `github-actions[bot]`-authored comments) can discover a legitimate,
 * concurrently running `pull_request_target` run of THIS workflow for
 * its own PR and cite that run's id in a forged marker -- the run-id is
 * bearer evidence, not provenance-bound. This does NOT widen what such a
 * forgery can actually waive, though: `touchesSelfReferentialAllowlist`
 * is fetched independently from the PR's own live file-changes API,
 * never from the comment, so a forged marker can only cause a PR that
 * genuinely touches the allowlist to get its (otherwise-legitimate)
 * waiver via forgery instead of via the real job -- the allowlist check
 * remains the load-bearing security boundary. The one CONCRETE exploit
 * this bearer-evidence gap enabled -- a forged `claim-id:none` marker
 * validating on a PR whose closing issues expose ambiguous, multiple
 * active claims, a state the posting helper itself always refuses to
 * post ANY marker for -- was closed directly in `autoWaiverValid`'s own
 * `claimCandidateAmbiguous` check below.
 *
 * kurone-kito/idd-skill#2912 (round 1): the general provenance-binding
 * gap the paragraph above described was first closed by
 * {@link verifySelfReferentialBootstrapWaiverProvenance} (proving the
 * cited run's own job actually executed the posting step, within a few
 * seconds of this specific comment's `createdAt`) paired with a
 * duplicate-run-id uniqueness check: no OTHER candidate marker citing
 * the same run id may ALSO independently pass that same provenance
 * check, scoped to provenance-PASSING candidates only so a legitimate
 * `gh run rerun <run-id>` (this repository's own standard automated
 * recovery path for a stuck `idd-advisory-convergence` instance,
 * `rerun-advisory-convergence.mts`) keeps working: its second, equally
 * genuine marker no longer shares the first attempt's window, so the
 * stale sibling fails provenance on its own rather than being
 * misclassified as a forgery collision.
 *
 * kurone-kito/idd-skill#2912 (round 2): that round-1 uniqueness check
 * had its own gap -- it trusted "no OTHER candidate is CURRENTLY
 * VISIBLE", a property an attacker with `issues: write` can falsify
 * after the fact by deleting the genuine marker once it posts (that
 * scope permits deleting ANY issue comment on the repository, not only
 * ones the deleting token itself authored), leaving a forged sibling as
 * the sole survivor of the next scan (independently found by both the
 * Codex and Copilot reviews of PR #2914). {@link verifySelfReferentialBootstrapWaiverArtifactBinding}
 * replaces the visibility-based uniqueness check with a positive-binding
 * one: the cited run's own trusted job execution now uploads a
 * run-scoped Actions artifact naming the exact comment id it posted
 * ({@link SELF_REFERENTIAL_WAIVER_ARTIFACT_NAME_PREFIX}), and a marker
 * only validates when it IS that exact, artifact-named comment.
 * Artifacts are scoped to the run that uploaded them by the Actions
 * runtime's own dedicated upload token, never by the shared
 * `GITHUB_TOKEN` `permissions:` surface comments (and check runs, which
 * share the same "any same-repository workflow can mutate them"
 * exposure) are created and mutated through, so no unrelated run can
 * add, edit, or remove an entry from that trusted set regardless of
 * which `permissions:` it self-grants. Deleting the genuine comment now
 * only removes it from the LIVE candidate scan the correlation step
 * needs -- degrading this mechanism to "no auto-waiver" (fail closed),
 * never "the forged one wins". {@link verifySelfReferentialBootstrapWaiverProvenance}'s
 * window check remains in place as defense in depth (and still does the
 * rerun-disambiguation work described above); the round-1 duplicate-
 * timestamp-count mechanism it used to pair with has been removed
 * entirely, subsumed by the strictly stronger artifact binding. The one
 * residual this round does NOT close: an attacker who additionally
 * self-grants the broader, repository-wide `actions: write` permission
 * could delete the genuine run's artifact through Actions' own
 * artifact-management endpoint -- still only "no auto-waiver", never a
 * forged one, and outside the `issues: write`-scoped threat model both
 * findings (and this fix) are framed against. The pre-existing
 * maintainer-authorized waiver remains the documented escape hatch
 * either way.
 *
 * kurone-kito/idd-skill#2912 (round 3): round 2's artifact binding had
 * its own sibling gap, found by a Copilot review of PR #2914's round-2
 * commit -- it trusted a candidate's comment `id` alone, and `issues:
 * write` permits EDITING an existing issue comment's body in place, not
 * only deleting one, which preserves that comment's `id` AND `createdAt`
 * while replacing its content. An attacker could therefore wait for the
 * genuine marker to post (its `id` becomes artifact-trusted), then edit
 * that SAME comment's body to a forged marker citing the same run id --
 * round 2's check would still accept it, since it never looked at
 * content. {@link verifySelfReferentialBootstrapWaiverArtifactBinding}
 * now binds to the pair (comment `id`, SHA-256 digest of that comment's
 * exact body -- {@link digestExternalCheckWaiverMarkerBody}) rather than
 * `id` alone: the posting job hashes the body it reads back from the
 * GitHub API immediately after posting (`external-check-waiver.mts`'s
 * `ExternalCheckWaiverReport.bodyDigest`) and uploads it as part of the
 * artifact's name (`idd-self-waiver-marker-<comment-id>-<body-digest>`);
 * this consumer hashes the SAME live comment's CURRENT body during its
 * own scan. An edited body digests differently, so the `(id, bodyDigest)`
 * pair no longer matches any trusted binding and correlation fails
 * closed -- exactly the "no auto-waiver" degradation round 2 already
 * guarantees for deletion, now also covering in-place edits. Hashing the
 * body also transitively binds `headSha` and `run-id`, both embedded in
 * it, so an edit that tries to redirect a trusted marker at a different
 * commit or run is caught by the same mechanism, not a separate one. Both
 * sides hash an API-returned body verbatim -- so GitHub-side content
 * normalization (if any) cancels out identically on both sides in the
 * ordinary case, instead of producing a false-negative on a genuine,
 * unedited marker -- see {@link digestExternalCheckWaiverMarkerBody}'s own
 * doc comment for why, and round 4 immediately below for exactly which
 * API-returned body the posting side now hashes.
 *
 * kurone-kito/idd-skill#2912 (round 4): round 3's posting side had its
 * own race, found by a Copilot review of PR #2914's round-3 commit --
 * `ExternalCheckWaiverReport.bodyDigest` preferred a body observed in a
 * LATER, separate post-write re-read (`external-check-waiver.mts`'s own
 * `readPrComments()` reconcile, run for an unrelated reason: detecting a
 * concurrent duplicate waiver) over the body GitHub's create-comment API
 * call itself returned, falling back to the locally-sent string only when
 * that later re-read came up empty. That preference opened the same class
 * of window round 3 closes on THIS consumer's side: a same-repository
 * `issues: write` workflow could edit the genuine comment's body in the
 * interval between the POST returning and that later re-read running, and
 * the posting side would then hash and report the FORGED body as
 * `bodyDigest` -- which this consumer's own live-body scan (reading that
 * SAME, now-edited comment) would then match, validating the edit as if
 * the trusted job had posted it verbatim. Round 4 removes that fallback
 * entirely: the posting side now hashes ONLY the `body` field the
 * create-comment response returns for the exact POST that created the
 * comment -- returned atomically, in the same API call, with no window
 * for an intervening edit -- and reports no `bodyDigest` at all (never
 * substituting a later, mutable read) when that response lacks a body
 * string. This consumer needs no change for round 4: it already hashes
 * the live comment's CURRENT body during its own scan, and a body edited
 * after posting already fails to match the (now correctly
 * POST-response-bound) trusted digest either way.
 *
 * Precondition on "the cited job's step conclusion is `success`"
 * actually implying it posted a marker: `runExternalCheckWaiver`'s own
 * `--auto-bootstrap` path can report step-level `success` on a
 * deliberate no-op skip (never posting) when
 * `ciGate.externalCheckWaivers.mode` is not `maintainer-authorized` or
 * the selector is not registered under
 * `ciGate.externalChecks.waivable` (`external-check-waiver.mts`'s
 * `benignAutoBootstrapSkipReasons` set). This is self-consistent by
 * construction, not a separate gap to close: `summarizeExternalCheckWaivers`
 * gates `.valid` classification on that exact same
 * `mode`/`waivableSelectors` policy, read from the same trusted
 * checkout at consume time -- when the benign-skip path is reachable,
 * no self-referential-bootstrap-auto marker (genuine or forged) ever
 * reaches `.valid` for `autoWaiverValid`'s `.some()` to iterate in the
 * first place, so the step-success-without-posting case never actually
 * gets evaluated for provenance. Still worth stating explicitly, since
 * an adopter who reads only this file's own trust chain (not
 * `external-check-waiver.mts`'s posting-side logic too) could otherwise
 * read "step succeeded" as an unconditional proof of posting. */
// The doc comment above (kurone-kito/idd-skill#2657 and later rounds)
// describes the whole trigger set. kurone-kito/idd-skill#4015 splits that
// set into the two lists below, and SELF_REFERENTIAL_WAIVER_TRIGGER_FILES
// after them is their union.

/** kurone-kito/idd-skill#4015: the trigger files whose own edit still
 * receives the self-referential-bootstrap-auto waiver -- the waiver's
 * trust path and its policy and workflow inputs, but none of the files
 * in {@link SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES}. */
export const SELF_REFERENTIAL_WAIVER_BOOTSTRAP_FILES = [
  'src/scripts/advisory-wait-state.mts',
  'src/scripts/rerun-advisory-convergence.mts',
  'src/scripts/external-check-waiver.mts',
  'src/scripts/marker-helpers.mts',
  'src/scripts/provider-adapter-github.mts',
  '.github/idd/config.json',
  '.github/workflows/idd-advisory-convergence.yml',
  '.github/workflows/idd-advisory-convergence-comment.yml',
] as const;

/** kurone-kito/idd-skill#4015: the trigger files that decide this gate's
 * verdicts -- which review counts as converged, which finding counts as
 * settled, and the policy reads behind them. A diff that touches one of
 * these never receives the self-referential-bootstrap-auto waiver: it
 * passes only through a fresh converged review, through an approving
 * review on the current HEAD from a login in the configured
 * `trustedMarkerActors` list (see `computeAdvisoryConvergenceVerdict`), or
 * through the maintainer-authorized waiver, which applies after the
 * deadline or while Copilot is terminally unavailable.
 * Observed incident: PR #3999 (issue #3945) and PR #4000 (issue #3942)
 * both merged through the waiver, and PR #4000 changed the cited-item
 * rules that decide whether a finding counts as settled, with no
 * independent check. A test pins that each trigger file is in exactly one
 * of this list and {@link SELF_REFERENTIAL_WAIVER_BOOTSTRAP_FILES}. */
export const SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES = [
  'src/scripts/advisory-convergence.mts',
  'src/scripts/advisory-wait-policy.mts',
  'src/scripts/protocol-helpers.mts',
  // The verdict delegates Clause 1 selection and the cited-item rules to
  // these two modules; PR #4000 changed both (Codex review, PR #4044).
  'src/scripts/review-clause.mts',
  'src/scripts/copilot-review-body.mts',
  // #5507 (CodeRabbit review): the low-risk modules now decide whether this
  // gate converges, so a change to them gets the same independent review.
  'src/scripts/low-risk-tier.mts',
  'src/scripts/low-risk-tier-files.mts',
] as const;

/** The full self-referential trigger set for this source repository: the
 * union of {@link SELF_REFERENTIAL_WAIVER_BOOTSTRAP_FILES} and
 * {@link SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES}. The posting job in
 * `.github/workflows/idd-advisory-convergence.yml` keeps a hand-synced
 * copy of both lists: it posts only for a diff that touches a bootstrap
 * file and no decision-rule file. */
export const SELF_REFERENTIAL_WAIVER_TRIGGER_FILES: readonly string[] = [
  ...SELF_REFERENTIAL_WAIVER_BOOTSTRAP_FILES,
  ...SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES,
];

/** kurone-kito/idd-skill#2657 (Codex + Copilot review, PR #2895): the
 * source repository's own identity, used ONLY to select
 * {@link SELF_REFERENTIAL_WAIVER_TRIGGER_FILES} as-is for this
 * repository's own required check instead of a profile-derived set --
 * this repository's checker files are its own `.mts` sources regardless
 * of its configured `helperRuntime.profile` (`package-manager`, chosen
 * for its own IDD dependency, not for this workflow's own file layout).
 * A literal repository-identity check inside otherwise-generic
 * distributed code is an intentional, narrow exception, not a pattern to
 * extend -- every other repository-specific behavior in this codebase is
 * config-driven, never an identity check. */
const SELF_REFERENTIAL_ALLOWLIST_ORIGIN_REPOSITORY = 'kurone-kito/idd-skill';

/** kurone-kito/idd-skill#2657 (Codex + Copilot review, PR #2895): the
 * trigger-file allowlist a given repository/profile pair actually
 * verifies against at consume time, mirroring the derivation the
 * distributed `idd-template/` copy of `idd-advisory-convergence.yml`'s
 * own posting-side bash step performs (kept in sync by hand across the
 * two languages/files, the same convention already used for
 * {@link SELF_REFERENTIAL_WAIVER_TRIGGER_FILES} itself). The two
 * workflow paths and the runtime config are both profile-invariant --
 * every profile's own checker version pin lives in one of the four base
 * paths or in the profile-specific paths below. Granularity is
 * deliberately whole-file, matching this repository's own
 * `.mts`-based allowlist: a `package.json` touch for any reason (not
 * only an `idd-skill` dependency bump) satisfies the `package-manager`
 * case, exactly as an unrelated `.mts` edit already satisfies this
 * repository's own case today.
 *
 * kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 8):
 * `.github/idd/config.json` is included for EVERY profile, not only
 * `ephemeral-npx` (whose own checker-version pin lives there via
 * `helperRuntime.packageSpec`) -- both the posting job and this
 * verdict job check out the repository's trusted default branch, never
 * the PR head, so a PR that fixes a broken checker by migrating
 * `helperRuntime.profile` itself (e.g. `package-manager` to
 * `ephemeral-npx`, to work around a broken lockfile/manager
 * detection) resolves the OLD, still-broken profile on both sides.
 * Scoping the config file to only the profile it happens to migrate
 * TO would leave every other profile's own migration-via-config-only
 * fix permanently unable to trigger this bypass -- the same trap this
 * mechanism exists to escape. The config file is itself one of this
 * check's own policy inputs (`ciGate`, `advisoryWait`, `helperRuntime`
 * all live there) regardless of profile, so this is a generalization
 * of an existing category, not a scope-widening exception. */
export function resolveSelfReferentialTriggerFiles(
  helperRuntimeProfile: string | undefined,
  repositoryFullName: string | undefined,
): readonly string[] {
  if (
    String(repositoryFullName ?? '').toLowerCase() ===
    SELF_REFERENTIAL_ALLOWLIST_ORIGIN_REPOSITORY
  ) {
    return SELF_REFERENTIAL_WAIVER_TRIGGER_FILES;
  }
  const basePaths = [
    '.github/idd/config.json',
    '.github/workflows/idd-advisory-convergence.yml',
    '.github/workflows/idd-advisory-convergence-comment.yml',
  ];
  switch (helperRuntimeProfile) {
    case 'vendored-node':
      return [
        'scripts/advisory-convergence.mjs',
        'scripts/advisory-wait-state.mjs',
        'scripts/advisory-wait-policy.mjs',
        'scripts/rerun-advisory-convergence.mjs',
        'scripts/external-check-waiver.mjs',
        'scripts/marker-helpers.mjs',
        'scripts/protocol-helpers.mjs',
        'scripts/provider-adapter-github.mjs',
        ...basePaths,
      ];
    case 'package-manager':
      return [
        'package.json',
        'package-lock.json',
        'npm-shrinkwrap.json',
        'pnpm-lock.yaml',
        'yarn.lock',
        ...basePaths,
      ];
    // ephemeral-npx (which pins its checker version via
    // helperRuntime.packageSpec in the config file above) and every
    // other/unresolved profile have no additional profile-specific path
    // of their own, so both resolve to the profile-invariant base set
    // via this default.
    default:
      return basePaths;
  }
}

/** kurone-kito/idd-skill#4015: the decision-rule paths a given
 * repository verifies against at consume time -- a diff that touches one
 * of them gets no self-referential-bootstrap-auto waiver. Only this source
 * repository has a decision-rule list
 * ({@link SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES}); every other
 * repository's profile-derived set from
 * {@link resolveSelfReferentialTriggerFiles} stays bootstrap-only, so
 * adopters keep today's behavior. */
export function resolveSelfReferentialDecisionRuleFiles(
  repositoryFullName: string | undefined,
): readonly string[] {
  return String(repositoryFullName ?? '').toLowerCase() ===
    SELF_REFERENTIAL_ALLOWLIST_ORIGIN_REPOSITORY
    ? SELF_REFERENTIAL_WAIVER_DECISION_RULE_FILES
    : [];
}

/** kurone-kito/idd-skill#4015: whether the latest gating review from some
 * login in `approverLogins` is an `APPROVED` review of `prHeadSha`. "Latest
 * gating review" is the merge gate's own rule
 * (`indexLatestGatingReviewsByAuthor`): `COMMENTED` and `PENDING` reviews
 * never replace an earlier verdict, a later `CHANGES_REQUESTED` review
 * withdraws an earlier approval, and dismissing the approval sets that
 * same review's state to `DISMISSED`. */
export function hasTrustedHeadApproval(
  reviews: readonly ReviewPayload[],
  prHeadSha: string,
  approverLogins: readonly string[],
): boolean {
  const approvers = new Set(
    approverLogins
      .map((login) =>
        String(login ?? '')
          .trim()
          .toLowerCase(),
      )
      .filter(Boolean),
  );
  const head = String(prHeadSha ?? '')
    .trim()
    .toLowerCase();
  if (approvers.size === 0 || head === '') return false;
  for (const [login, review] of indexLatestGatingReviewsByAuthor([
    ...reviews,
  ])) {
    if (
      approvers.has(login) &&
      String(review.state ?? '') === 'APPROVED' &&
      String(review.commitId ?? '')
        .trim()
        .toLowerCase() === head
    ) {
      return true;
    }
  }
  return false;
}

/** kurone-kito/idd-skill#2657: this gate's own workflow file path, as
 * reported by the GitHub Actions runs API's `path` field -- the value a
 * self-referential-bootstrap-auto waiver's `run-id:` lookup must match
 * (trust condition (c)). Declared as its own explicit literal (Copilot
 * review, PR #2895) rather than derived by indexing into
 * {@link SELF_REFERENTIAL_WAIVER_TRIGGER_FILES} -- an index-derived value
 * would silently point at the wrong entry if that array is ever
 * reordered. A dedicated test asserts this value is still a member of
 * that array, so the two can never drift apart despite being declared
 * independently. */
export const ADVISORY_CONVERGENCE_WORKFLOW_PATH =
  '.github/workflows/idd-advisory-convergence.yml';

// kurone-kito/idd-skill#2657: `SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON` /
// `SELF_REFERENTIAL_BOOTSTRAP_AUTO_EXPIRY` are declared in
// `advisory-wait-policy.mts` (imported above) and re-exported here for
// backward-compatible call sites, rather than declared locally: this file
// already imports FROM `external-check-waiver.mts`
// (`resolveCollaboratorAuthority`/`normalizeAuthorityEvidence`), which also
// needs these two constants for its own `--auto-bootstrap` CLI mode --
// declaring them in either file directly would form an import cycle.
export {
  SELF_REFERENTIAL_BOOTSTRAP_AUTO_EXPIRY,
  SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
} from './advisory-wait-policy.mts';

/** #1719: stable, machine-readable tokens for
 * `sameHeadReroll.ineligibleReasons` -- one per boolean term of the
 * `eligible` conjunction, in the same order the conjunction is written in
 * `computeAdvisoryConvergenceVerdict` below, so a report-mode caller can
 * self-diagnose a stuck AW6 reroll without re-deriving the eligibility rule
 * from `idd-advisory-wait.instructions.md` by hand. Exported (rather than
 * inlined as string literals at each call site) so tests reference the same
 * single source of truth the implementation does. */
export const SAME_HEAD_REROLL_INELIGIBLE_REASON = {
  SCOPE_NOT_APPLICABLE: 'scope-not-applicable',
  REVIEW_PENDING: 'review-pending',
  UNRESOLVED_COPILOT_THREADS: 'unresolved-copilot-threads',
  MISSING_REGULAR_COMMENT_DISPOSITION: 'missing-regular-comment-disposition',
  REVIEW_ITEM_COUNT_UNKNOWN: 'review-item-count-unknown',
  REVIEW_ITEM_COUNT_NOT_POSITIVE: 'review-item-count-not-positive',
  ALREADY_SATISFIED_VIA_REVIEW_ACK: 'already-satisfied-via-review-ack',
} as const;

/** The exact token union `sameHeadReroll.ineligibleReasons` may contain
 * (#1719 PR review). Narrowing the field from a bare `string[]` to this
 * union at the type level, and the schema's `items` to the matching
 * `enum`, makes the "stable, machine-readable token" contract
 * self-documenting and catches an accidental new/typo'd token at compile
 * time or schema-validation time instead of silently widening the
 * contract. */
export type SameHeadRerollIneligibleReasonToken =
  (typeof SAME_HEAD_REROLL_INELIGIBLE_REASON)[keyof typeof SAME_HEAD_REROLL_INELIGIBLE_REASON];

/** #2143: stable tokens for `nextActions[].token` -- one per branch of
 * {@link collectAssertNextActions}, the same catalog the stderr track
 * (`formatAssertNextActions`) already prints. Exported so tests can pin
 * the set. The schema `enum` is hand-maintained beside this object and
 * must stay in sync; the pin test compares both. */
export const ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN = {
  INDETERMINATE_APPLICABILITY: 'indeterminate-applicability',
  REQUEST_REVIEW: 'request-review',
  REQUEST_RE_REVIEW: 'request-re-review',
  DISPOSITION_POSTED_ITEMS: 'disposition-posted-items',
  DISPOSITION_THREADS: 'disposition-threads',
  ACK_SUPPRESSED: 'ack-suppressed',
  STAMPED_DISPOSITION_SUPPRESSED: 'stamped-disposition-suppressed',
  WAIVER_TERMINAL: 'waiver-terminal',
  HOLD_TERMINAL: 'hold-terminal',
  WAIVER_DEADLINE: 'waiver-deadline',
  HOLD_DEADLINE: 'hold-deadline',
  SAME_HEAD_REROLL: 'same-head-reroll',
  REREAD_VERDICT: 'reread-verdict',
} as const;

export type AdvisoryConvergenceNextActionToken =
  (typeof ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN)[keyof typeof ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN];

/** One mechanically usable next-action item (#2143). `pointer` is the
 * concrete command or phase pointer the stderr block already printed
 * for that branch; a multi-command pointer is newline-separated. */
export interface AdvisoryConvergenceNextAction {
  token: AdvisoryConvergenceNextActionToken;
  summary: string;
  pointer: string;
}

// `GhAuthorPayload` (author reference embedded in GitHub REST/GraphQL
// payloads) now lives in `review-clause.mts` and is imported above --
// `__typename` (#1686) is GraphQL-only; this file's own `reviewThreads` /
// thread-comment-page queries request it explicitly (see
// `fetchReviewThreads` / `fetchThreadCommentPages`, and
// `fetchReviewsAndHeadCommit` in `review-clause.mts`), so every LIVE
// payload this gate evaluates carries it; a fixture/test payload that
// omits it is treated as "unknown", never as a rejection -- see
// {@link isVerifiedCopilotAuthor} (also in `review-clause.mts`).

/** Issue/PR comment payload fields consumed by this helper. */
interface IssueCommentPayload {
  id?: string | number | null;
  body?: string | null;
  author?: GhAuthorPayload | null;
  user?: GhAuthorPayload | null;
  createdAt?: string | null;
  created_at?: string | null;
  updatedAt?: string | null;
  updated_at?: string | null;
  /** #3246: see `ProviderComment.lastEditedAt`'s doc comment
   * (provider-port.mts) for the three-state contract. Only populated when
   * the fetch that produced this row requested `includeEditState`. */
  lastEditedAt?: string | null;
}

// `ReviewPayload` (PR review payload, normalized from the GraphQL
// `reviews` connection) now lives in `review-clause.mts` and is imported
// above.

/** Review-thread reply node (GraphQL `reviewThreads` comment). */
interface ThreadCommentPayload {
  id?: string | null;
  body?: string | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  author?: GhAuthorPayload | null;
  pullRequestReview?: { id?: string | null } | null;
  /** #3269: see `IssueCommentPayload.lastEditedAt`'s #3246 doc comment
   * above for the three-state contract. Always populated here -- the
   * review-thread query is already GraphQL, unlike the REST issue-
   * comments read that field is opt-in for. */
  lastEditedAt?: string | null;
}

/** Review thread (GraphQL `reviewThreads` node). */
interface ReviewThreadPayload {
  id?: string | null;
  isResolved?: boolean | null;
  /** Q1 (#5546): the account that resolved the thread, from the port's
   * `resolvedByLogin`. `null` when no resolver is known. */
  resolvedBy?: { login?: string | null } | null;
  comments?: {
    pageInfo?: {
      hasNextPage?: boolean | null;
      endCursor?: string | null;
    } | null;
    nodes: ThreadCommentPayload[];
  } | null;
}

/** `gh pr view --json closingIssuesReferences` entry. */
interface ClosingIssueRefPayload {
  number?: number | null;
}

// `AdvisoryConvergenceReviewClause` (latest-review clause evidence,
// Clause 1 of the `converged` definition below) now lives in
// `review-clause.mts`; re-exported here so this file's existing public
// export surface stays unchanged for any consumer importing it from here.
export type { AdvisoryConvergenceReviewClause } from './review-clause.mts';

/** #4007: how the latest review's suppressed items split between items that
 * name a file or line (`citedCount`, each needing a stamped disposition
 * reply, #3942) and citation-free items (`citationFreeCount`, covered only
 * by a valid `review-ack`). `citedDispositionsSatisfied` and
 * `reviewAckValid` are the same values the `suppressedCount` clause reads. */
export interface AdvisorySuppressedCitation {
  citedCount: number;
  citationFreeCount: number;
  citedDispositionsSatisfied: boolean;
  reviewAckValid: boolean;
}

/** Verdict-level review clause: the raw latest-review clause plus the
 * #4007 suppressed-citation breakdown. The raw clause returned by
 * `resolveLatestCopilotReviewClause` is unchanged. */
export interface AdvisoryConvergenceReviewReport
  extends AdvisoryConvergenceReviewClause {
  suppressedCitation: AdvisorySuppressedCitation;
}

/** Thread clause evidence (Clause 2 of the `converged` definition). A
 * Copilot-authored thread satisfies this clause when it is resolved
 * (regardless of marker) or, if unresolved, carries a fresh disposition
 * marker -- see the `converged` computation for the exact rule. The one
 * exception is a thread that holds a pending decision: it counts as resolved
 * only when a trusted account resolved it (Q1, #5546). */
export interface AdvisoryConvergenceThreadClause {
  copilotThreadCount: number;
  blockingIds: string[];
  /** kurone-kito/idd-skill#4306: the subset of `blockingIds` whose newest
   * IDD reply is a pending decision (`**Awaiting maintainer decision**`,
   * alone or in a later paragraph of an `**Accepted**` reply). Such a thread
   * stays blocking until a settled reply follows the pending one, and a
   * resolved one stays blocking unless a trusted account resolved it (Q1,
   * #5546). */
  pendingDecisionIds: string[];
  /** Q1 (#5546): the subset of `pendingDecisionIds` that is already
   * resolved, by an account that is not confirmed as trusted to settle a
   * pending decision (a lookup that fails reads the same way). While the hold
   * stays, such a thread has to be reopened; waiting or replying does not
   * clear it, and a settled reply after the maintainer's decision does. Present
   * only when non-empty, so a verdict without one is byte-identical to the one
   * before this field existed. */
  resolvedPendingDecisionIds?: string[];
  blockingCount: number;
  satisfied: boolean;
}

/** Deadline-clock evidence. */
export interface AdvisoryConvergenceDeadline {
  minutes: number;
  /** kurone-kito/idd-skill#3253: the committer-supplied HEAD commit
   * timestamp -- informational only. See `headObservedAt` for the actual
   * clock `elapsedMinutes`/`passed` are measured from. */
  headCommittedAt: string;
  /** kurone-kito/idd-skill#3253: the earliest GitHub-recorded check-suite
   * `createdAt` for the current HEAD commit -- the actual deadline clock,
   * unlike the committer-supplied `headCommittedAt` above, which GitHub
   * never verifies and which can lag the actual push. */
  headObservedAt: string;
  elapsedMinutes: number | null;
  passed: boolean;
}

/** Waiver escape-hatch evidence. */
export interface AdvisoryConvergenceWaiver {
  mode: string;
  checkSelector: string;
  activeClaimId: string;
  validCount: number;
  /** #2353: whether a repository-scoped `providerOutage.declarationTarget`
   * declaration relieves this gate's own selector -- independent of
   * `validCount`, which stays direct-per-pull-request-waiver-marker-only
   * (the schema-locked, truthfully-reported count #2021 already
   * established). See {@link evaluateProviderOutageRelief}. */
  outageRelieved: boolean;
  /** kurone-kito/idd-skill#2657 (Copilot review, PR #2895): whether a
   * valid, run-bound `self-referential-bootstrap-auto` waiver makes
   * `ready` true through the independent disjunct in the `ready`
   * formula. Like `decisionRuleApprovalValid` (kurone-kito/idd-skill#4015),
   * and unlike the other fields on this object, it is
   * evaluated UNCONDITIONALLY -- never gated behind
   * `deadlinePassed`/`terminalUnavailable` the way `validCount`/
   * `outageRelieved` (and the `waived` field they feed) are. Reported
   * here so a `ready: true` verdict reached solely through this path
   * is self-explaining, rather than leaving every other waiver/
   * readiness field false/inapplicable with no visible cause. */
  autoWaiverValid: boolean;
  /** kurone-kito/idd-skill#4015: whether this pull request's diff touches
   * a decision-rule trigger file
   * ({@link resolveSelfReferentialDecisionRuleFiles}). When `true`,
   * `autoWaiverValid` is always `false`. */
  decisionRuleFilesTouched: boolean;
  /** kurone-kito/idd-skill#4015: whether a login in the configured
   * `trustedMarkerActors` list approved the current HEAD of a pull request
   * whose diff touches a decision-rule file. Like `autoWaiverValid`, it
   * feeds `ready` unconditionally. Always `false` when
   * `decisionRuleFilesTouched` is `false`. */
  decisionRuleApprovalValid: boolean;
}

/** Scope gate evidence for the advisory-convergence verdict.
 *
 * `status: 'indeterminate'` (#1686) is a third, deliberately distinct
 * outcome from `not_applicable`: it means this PR carries real evidence of
 * IDD claim activity (a trusted `claimed-by` marker exists somewhere in its
 * candidate claim-issue history, or its closing references are ambiguous
 * between two or more actively-claimed issues, or its linked issue has an
 * active claim whose recorded branch does not match the PR's own head
 * branch) but the claim linkage the `idd-claimed` scope needs cannot be
 * resolved cleanly right now. Unlike `not_applicable`, `indeterminate`
 * NEVER makes the verdict `ready` on its own (see `converged`/`ready`
 * below) -- it still falls through the existing deadline+maintainer-waiver
 * escape hatch like any other non-converged verdict, so a human can either
 * repair the claim linkage or explicitly waive this check, but the
 * executing session cannot manufacture readiness by omitting, duplicating,
 * or letting its own claim linkage go missing. `not_applicable` stays
 * reserved for a PR with NO such evidence at all -- a genuine non-IDD
 * contribution this scope must not block. */
export interface AdvisoryConvergenceApplicability {
  scope: 'all-prs' | 'idd-claimed';
  status: 'applicable' | 'not_applicable' | 'indeterminate';
  reason: string;
}

/** #1719: eligibility-relevant `dispositionEvidence` counters, exposed so
 * the numeric input behind `sameHeadReroll`'s
 * `missing-regular-comment-disposition` term is visible on the report
 * object and not only its pass/fail verdict. A narrow, counters-only
 * projection of `DispositionEvidenceSummary` (protocol-helpers.mts) --
 * deliberately NOT the same shape as `pre-merge-readiness.mjs`'s own
 * `dispositionEvidence` field (which additionally carries `route` /
 * `blockingCount` / full missing-item lists for the F2 merge gate); this
 * gate's `dispositionEvidence` never gates anything by itself and has no
 * `route` field. */
export interface AdvisoryConvergenceDispositionEvidence {
  /** Outstanding non-thread regular PR comments (from a non-agent author)
   * lacking a fresh disposition marker. The exact counter
   * `sameHeadReroll.eligible`'s `missing-regular-comment-disposition`
   * term reads. */
  missingRegularCommentCount: number;
  /** Review threads (resolved or unresolved, any authorship) still lacking
   * a fresh disposition marker. Adjacent evidence -- not itself one of the
   * six `sameHeadReroll.eligible` terms (Clause 2's Copilot-scoped subset
   * is `threads.blockingCount` above), but cheap to expose alongside its
   * sibling counter since both come from the same already-computed
   * `dispositionEvidence` summary. */
  missingThreadCount: number;
}

/** Bounded same-HEAD advisory reroll evidence (#1511) -- see the module
 * header for the full rationale. Purely additive: never referenced by the
 * `converged` / `waived` / `ready` computation. */
export interface AdvisoryConvergenceSameHeadReroll {
  /** `matchesHead: true`, `itemCount > 0` (or `suppressedCount > 0`),
   * every Copilot-authored thread resolved or validly dispositioned (a
   * pending-decision thread counts as resolved only when a trusted account
   * resolved it, Q1, #5546), no outstanding regular-comment disposition
   * evidence, AND the review is
   * not already `reviewSatisfied` via a valid `review-ack` (#2056) -- the
   * static item/suppressed count is the ONLY thing keeping `converged`
   * false for this HEAD, with no other triage work still outstanding. */
  eligible: boolean;
  /** #1719: one stable, machine-readable token per failing term of the
   * seven-term `eligible` conjunction above
   * (`SAME_HEAD_REROLL_INELIGIBLE_REASON`), in conjunction order; empty
   * exactly when `eligible` is `true`. Computed from the SAME seven terms
   * `eligible` itself reduces from (see the computation below), so the
   * two can never disagree -- a report-mode caller no longer has to
   * re-derive the eligibility rule by hand to self-diagnose a stuck AW6
   * reroll. */
  ineligibleReasons: SameHeadRerollIneligibleReasonToken[];
  /** Trusted `advisory-reroll:` marker count whose embedded HEAD SHA
   * matches the current HEAD (resets naturally on a new push, since a new
   * HEAD's markers start over). */
  count: number;
  /** Configured bounded budget (`advisoryWait.sameHeadRerollCap`, default
   * {@link DEFAULT_ADVISORY_SAME_HEAD_REROLL_CAP}). */
  cap: number;
  /** `count >= cap`: stop rerolling: fall through to the existing
   * non-converged path (deadline+waiver backstop, or hold). */
  exhausted: boolean;
  /** GitHub `created_at` of the latest trusted same-HEAD reroll marker, or
   * `''` if none exists yet. Deliberately the comment's server timestamp,
   * never the embedded (agent-supplied) one -- the same "clock anchor is
   * marker `created_at`, not embedded text" invariant AW2 already states
   * for `advisory-wait:`. */
  latestAt: string;
  /** `true` while a reroll marker exists, no primary-bot review has been
   * submitted after it yet, AND the configured `advisoryWait.pendingWindow`
   * has not yet elapsed since it was posted -- i.e. a reroll request is
   * still awaiting the bot's response. Recomputed fresh from GitHub state
   * on every call (never in-session memory), so it is resume/restart-safe:
   * a crash mid-poll cannot cause a duplicate reroll request. */
  inFlight: boolean;
  /** `eligible && !exhausted && !inFlight` -- the exact instant it is safe
   * to request a fresh same-HEAD reroll. Precomputed so callers never need
   * to hand-compare ISO-8601 timestamps themselves. */
  requestable: boolean;
}

/** Full JSON verdict document printed by this CLI. */
export interface AdvisoryConvergenceVerdict {
  protocolVersion: '1';
  decisionAuthority: 'instructions';
  prNumber: number;
  prHeadSha: string;
  now: string;
  primaryBotLogin: string;
  applicability: AdvisoryConvergenceApplicability;
  review: AdvisoryConvergenceReviewReport;
  threads: AdvisoryConvergenceThreadClause;
  pending: boolean;
  /** #5507: the low-risk verdict of the current HEAD, present only when the
   * collector read it (see {@link AdvisoryConvergenceInputs.lowRiskTier}).
   * Reported as-is. It changes `pending`, `converged`, and `ready` only
   * through the no-review waiver described on
   * {@link AdvisoryConvergenceInputs.lowRiskTier}. */
  lowRiskTier?: ReturnType<typeof lowRiskTierHead>;
  deadline: AdvisoryConvergenceDeadline;
  waiver: AdvisoryConvergenceWaiver;
  /** #1719: see {@link AdvisoryConvergenceDispositionEvidence}. */
  dispositionEvidence: AdvisoryConvergenceDispositionEvidence;
  sameHeadReroll: AdvisoryConvergenceSameHeadReroll;
  /** #1570: `#1572`'s terminal Copilot stall-recovery state
   * (`buildCopilotRecoverySummary`, advisory-wait-state.mts), reported here
   * SEPARATELY from `deadline` above -- this gate's own review/thread/
   * deadline clauses are entirely unmodified by this field's presence. A
   * `state: "COPILOT_UNAVAILABLE"` verdict is waiver *eligibility* only; it
   * never sets `converged`/`ready` by itself (see the `waiver` /
   * `converged`/`ready` computation below). */
  terminal: CopilotRecoverySummary;
  converged: boolean;
  waived: boolean;
  ready: boolean;
  reasons: string[];
  /** #2143: structured next-action catalog shared with the stderr
   * track. Empty exactly when `ready` is true. Never feeds `ready`. */
  nextActions: AdvisoryConvergenceNextAction[];
}

/** Pure inputs to {@link computeAdvisoryConvergenceVerdict} (already fetched;
 * this function performs no I/O). */
export interface AdvisoryConvergenceInputs {
  prNumber: number;
  prHeadSha: string;
  reviews?: ReviewPayload[];
  threads?: ReviewThreadPayload[];
  comments?: IssueCommentPayload[];
  /** The linked (claim) issue's own comment stream, or `[]` when no linked
   * issue could be resolved -- see module header. Used only to resolve the
   * active claim for waiver validation; the `converged` computation itself
   * never depends on a claim. */
  claimEvents?: IssueCommentPayload[];
  /** #1686: true when at least one trusted, syntactically valid
   * `claimed-by` marker was ever posted on ANY of the PR's candidate claim
   * issues -- computed by the CLI-collection layer over the union of every
   * candidate's raw comment stream, independent of whether that history
   * currently resolves to an ACTIVE claim. `claimEvents` above can be `[]`
   * even when this is `true`: `pickResolvingClaimEvents` fails closed to
   * `[]` both when zero candidates resolve and when the linkage is
   * ambiguous, collapsing exactly the distinction this field restores (see
   * the module header's path 2 and path 4). Distinguishes a genuinely
   * non-IDD PR (no linked issue, no claim history ever -- `false`, stays
   * `not_applicable`) from an IDD-shaped PR whose claim linkage is
   * currently broken (a stale or released claim -- `true`, becomes
   * `indeterminate`). Required: every construction site must state the
   * value explicitly (`false` for a PR with no claim history to report) --
   * `collectFromGitHub` always computes and forwards it via
   * `resolveClaimEvidence`, so an omitted field on this typed interface
   * would signal a broken forwarding path, not a legitimate "no history"
   * case (kurone-kito/idd-skill#1814). An untyped JS caller of the emitted
   * `.mjs` that omits it (or passes a non-boolean) is rejected at runtime
   * with a thrown `Error` instead of silently coercing to `false`
   * (kurone-kito/idd-skill#1821). */
  claimMarkerHistoryPresent: boolean;
  /** #1686: true when two or more of the PR's candidate claim issues each
   * independently resolve an ACTIVE trusted claim -- the disambiguation
   * failure `pickResolvingClaimEvents` already fails closed to `[]` for
   * (module header path 2). An explicit `--claim-issue` target has no
   * ambiguity to resolve, so the CLI-collection layer always reports
   * `false` for it (see `classifyClaimCandidateAmbiguity`). Required for the
   * same reason as `claimMarkerHistoryPresent` above (kurone-kito/idd-skill#1814).
   * Checked BEFORE `claimMarkerHistoryPresent` in the
   * applicability computation so the more specific "which failure mode"
   * reason wins -- an ambiguous set of candidates trivially also has claim
   * history (an active claim cannot exist without a valid marker), so the
   * two fields are not mutually exclusive; the check order is what makes
   * the reported `reason` precise. Validated the same way
   * `claimMarkerHistoryPresent` is -- an untyped `.mjs` caller that omits
   * it (or passes a non-boolean) is rejected at runtime with a thrown
   * `Error` instead of silently coercing to `false`
   * (kurone-kito/idd-skill#1821). */
  claimCandidateAmbiguous: boolean;
  /**
   * kurone-kito/idd-skill#3330: loop membership for a `none` waiver.
   * `collectFromGitHub` classifies it from the closing references, the
   * closing issues' claim state, and the PR comments it already loaded.
   * Omitted fails closed to in-loop inside `summarizeExternalCheckWaivers`.
   * Do not infer this from `claimEvents`: an empty stream is both a
   * genuinely claimless PR and an in-loop released claim.
   */
  loopMembership?: PrLoopMembership;
  /** #1906: `true` when the PR's own author resolves to a GitHub
   * Bot-typed account (`__typename === 'Bot'`), fetched via a small
   * dedicated GraphQL query in `collectFromGitHub` (the REST-shaped `gh
   * pr view --json author` fetch there carries only `login`, no type
   * discriminator). Optional and read as `=== true` (unlike
   * `claimMarkerHistoryPresent`/`claimCandidateAmbiguous` above,
   * deliberately NOT required-with-throw): a missing, `undefined`, or
   * non-boolean value already fails closed to `false` -- "not a
   * Bot-typed author" -- which keeps today's `applicable`/`all-prs`
   * outcome, the same safe direction this field's own consumer
   * (`options.exemptBotAuthoredPrs`) already defaults to when unset. */
  prAuthorIsBot?: boolean;
  /** kurone-kito/idd-skill#2657: pre-resolved `GET
   * /repos/{owner}/{repo}/actions/runs/{run-id}` evidence, keyed by the
   * run id (as a string) named in a candidate
   * `self-referential-bootstrap-auto` waiver marker's `run-id:` field.
   * `collectFromGitHub` fetches this (network); this pure verdict
   * function only reads it -- an absent key or an `{error}` entry means
   * "could not resolve", which the four-condition check below always
   * treats as a rejection, never a pass. */
  autoWaiverRunLookups?: Record<
    string,
    | {
        path?: string | null;
        headSha?: string | null;
        repositoryFullName?: string | null;
        event?: string | null;
      }
    | { error: string }
  >;
  /** kurone-kito/idd-skill#2912: pre-resolved `GET
   * /repos/{owner}/{repo}/actions/runs/{run-id}/jobs` evidence for the
   * SAME run ids `autoWaiverRunLookups` above resolves, narrowed at
   * collect time to the one job/step this consumer cares about: the
   * cited run's own `idd-advisory-convergence-self-waiver` job's "Post
   * the self-referential-bootstrap-auto waiver" step. `autoWaiverRunLookups`
   * alone proves the cited run has the right path/head-sha/repository/
   * event shape; it does NOT prove that run's own job actually executed
   * the step that posts this waiver kind -- a marker forged by an
   * unrelated same-repository `pull_request`-triggered workflow can cite
   * a real run's id and pass every run-level condition without having
   * been posted by that run's own job at all. `collectFromGitHub` fetches
   * this (network, same `MAX_AUTO_WAIVER_RUN_LOOKUPS`-bounded run-id set);
   * this pure verdict function only reads it -- an absent key, an
   * `{error}` entry, a non-`success` `conclusion`, or a missing/invalid
   * `startedAt`/`completedAt` window all fail closed to "not proven",
   * never a pass. See {@link verifySelfReferentialBootstrapWaiverProvenance}. */
  autoWaiverRunJobLookups?: Record<
    string,
    | {
        conclusion?: string | null;
        startedAt?: string | null;
        completedAt?: string | null;
      }
    | { error: string }
  >;
  /** kurone-kito/idd-skill#2912 (round 2): every DISTINCT candidate
   * `self-referential-bootstrap-auto` marker (bot-authored, exact reason
   * token, exact check selector, a canonical positive-integer
   * `run-id:`, HEAD matching this PR's current HEAD) found citing a
   * given run id, paired with its own comment `id` and `createdAt`,
   * collected over the FULL, unfiltered comment set -- deliberately not
   * `autoWaiverEvidence.valid`'s own post-expiry/claim-binding
   * filtering, which could let a genuine marker drop out (expired)
   * while a freshly-forged marker citing the SAME run id remains
   * `.valid`. `collectFromGitHub` derives this for free from the same
   * comment scan that already builds the bounded run-id lookup set (no
   * extra network call). Read by
   * {@link verifySelfReferentialBootstrapWaiverArtifactBinding} to
   * correlate a `.valid` entry (which carries no comment `id` of its
   * own) back to the specific live comment it came from, by matching
   * `createdAt` -- ambiguous when two DISTINCT comments citing the same
   * run id share the same wall-clock second, which fails closed for
   * BOTH rather than guessing (see that function's own doc comment).
   *
   * kurone-kito/idd-skill#2912 (round 3): also carries each candidate's
   * own `bodyDigest` -- the SHA-256 hex digest of THIS candidate's live
   * body ({@link digestExternalCheckWaiverMarkerBody}) -- required,
   * alongside `id`, for {@link verifySelfReferentialBootstrapWaiverArtifactBinding}
   * to reject an edited-in-place forgery that kept the genuine comment's
   * `id` and `createdAt` but replaced its content: `id` alone (round 2)
   * is no longer sufficient once an attacker can rewrite a trusted
   * comment's body without changing its `id`. See that function's own
   * doc comment. */
  autoWaiverRunIdCandidates?: Record<
    string,
    { id: string; createdAt: string; bodyDigest: string }[]
  >;
  /** kurone-kito/idd-skill#2912 (round 2, extended round 3): the SET of
   * `(comment id, body digest)` bindings a cited run id's own trusted
   * `idd-advisory-convergence-self-waiver` job execution recorded
   * actually posting, recovered from the `name` of every
   * `idd-self-waiver-marker-<comment-id>-<body-digest>`-prefixed Actions
   * artifact that run uploaded (see
   * {@link SELF_REFERENTIAL_WAIVER_ARTIFACT_NAME_PREFIX}). More than one
   * binding is expected, not anomalous, across a legitimate `gh run
   * rerun`: each attempt uploads its own artifact rather than replacing
   * the prior one, so the trusted set only grows: the provenance/window
   * check (`autoWaiverRunJobLookups` above) still disambiguates which
   * ONE of those bindings belongs to the LATEST attempt. `collectFromGitHub`
   * fetches this (network, same `MAX_AUTO_WAIVER_RUN_LOOKUPS`-bounded
   * run-id set); this pure verdict function only reads it -- a lookup
   * failure or an absent/empty set both fail closed to "nothing
   * trusted", never a pass. This is the binding condition that replaces
   * this file's PRIOR "no duplicate candidate currently visible"
   * uniqueness check (kurone-kito/idd-skill#2912, round 1): a bare
   * count over the currently-visible comment set is defeated by an
   * attacker who posts a forged sibling and then DELETES the genuine
   * marker before this consumer ever runs (`issues: write`, the same
   * scope this file's own comments already assume such an attacker
   * has, permits deleting ANY issue comment on the repository, not only
   * ones the deleting token itself authored) -- leaving the forged
   * marker as the sole survivor of the scan. Round 2 bound the id alone;
   * round 3 additionally binds the exact body a same id must carry
   * (`bodyDigest`), closing the sibling edit-in-place gap round 2 left
   * open -- see {@link verifySelfReferentialBootstrapWaiverArtifactBinding}'s
   * own doc comment for the full exploit chain both rounds close and why
   * a run-scoped Actions artifact (created through a token the shared
   * `GITHUB_TOKEN` `permissions:` surface cannot reach) closes it. */
  autoWaiverRunArtifactBindings?: Record<
    string,
    { id: string; bodyDigest: string }[]
  >;
  /** kurone-kito/idd-skill#2657 (Codex review, PR #2895): the PR's own
   * changed file paths. In this source repository, which has a
   * decision-rule list, `collectFromGitHub` fetches them on every run
   * (kurone-kito/idd-skill#4015; see its comment above the fetch). In
   * every other repository it fetches them only when at least one
   * candidate self-referential-bootstrap-auto marker exists (same
   * cost-optimization scope as `autoWaiverRunLookups`) --
   * `undefined`/`[]` otherwise, which correctly makes `autoWaiverValid`
   * always `false` in that case regardless (no candidate marker to
   * validate against either). This independent, consume-time check is
   * required, not merely defense in depth: the four run-id trust
   * conditions alone prove a marker was posted by a genuine run of
   * THIS repository's own workflow file, but never prove that run's
   * own allowlist check actually found a match -- any PR that can get
   * `github-actions[bot]` to post an issue comment via a PR-authored,
   * `pull_request`-triggered workflow with `issues: write` (a
   * same-repository PR fully controls that trigger's own workflow
   * content) could otherwise forge a marker citing the ordinary
   * verdict job's own trivially-discoverable `pull_request_target` run
   * id for its own HEAD -- which independently satisfies path/head-
   * SHA/repository/event -- and bypass advisory convergence for a
   * change that never touched the allowlist at all.
   *
   * kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 12):
   * `collectFromGitHub` populates this from BOTH
   * `listChangeRequestChangedFiles` (current paths) AND
   * `listChangeRequestRenamedFromPaths` (renamed files' OLD paths),
   * concatenated -- a rename-shaped checker repair away from an
   * allowlisted path must still be recognized here, even though the
   * general-purpose changed-file list those OTHER port method's own
   * consumers key CODEOWNERS/required-reviewer resolution on
   * deliberately excludes rename sources now (see that method's own
   * doc comment for the pollution incident this split fixes). */
  changedFilePaths?: string[];
  /** #5507: the low-risk verdict of the current HEAD (#5506's
   * `lowRiskTierHead`), read by `collectFromGitHub` only for a pull request
   * with no Copilot review under the default Copilot bot; absent otherwise.
   * {@link computeAdvisoryConvergenceVerdict} waives the no-review
   * `pending` state only when this is `low-risk`, `copilotPending` is
   * `false`, and the other conditions on `pending` hold. */
  lowRiskTier?: ReturnType<typeof lowRiskTierHead>;
}

/** Pure options accepted by {@link computeAdvisoryConvergenceVerdict}. */
export interface AdvisoryConvergenceOptions {
  now: string;
  primaryBotLogin?: string;
  trustedMarkerLogins?: unknown[] | null;
  advisoryBotLogins?: unknown[] | null;
  convergenceScope?: 'all-prs' | 'idd-claimed';
  /** Normalized `critiqueLoop.triageRecord`, used only to render
   * actionable disposition pointers. Defaults to `off` for direct callers. */
  triageRecord?: 'off' | 'record' | 'enforce';
  /** #1906: `advisoryWait.exemptBotAuthoredPrs` -- opt-in, off by
   * default. When `true`, `convergenceScope` is `'all-prs'`, the PR
   * author is Bot-typed (`inputs.prAuthorIsBot`), and
   * `claimMarkerHistoryPresent` is `false`, the applicability
   * computation below classifies the PR `not_applicable` (reason
   * `bot-authored-no-claim-history`) instead of the ordinary
   * `applicable`/`all-prs`. Read as `=== true`; every other case
   * (flag unset, `idd-claimed` scope, non-Bot author, or claim history
   * present) leaves today's behavior completely unchanged. */
  exemptBotAuthoredPrs?: boolean;
  /** #2137: `reviewPolicy` from `.github/idd/config.json`. Exact
   * `human-required` / `no-advisory` / `quiet-window` make this gate
   * `not_applicable` (ready through the existing `scopeNotApplicable`
   * path, never a fake `converged`). `copilot-advisory`, `external-bot`,
   * absent, or any other value keep today's Copilot / `primaryBotLogin`
   * applicability (fail-closed: invalid does not widen). Not a new
   * `convergenceScope` value; a trusted human approve is never a
   * Copilot substitute under `copilot-advisory`. */
  reviewPolicy?: string;
  prHeadRefName?: string | null;
  /** The PR author's login, excluded from "external feedback" the same way
   * `summarizeDispositionEvidenceForGate` excludes it elsewhere. */
  prAuthorLogin?: string | null;
  /** ISO-8601 timestamp for the current HEAD commit; informational only
   * (kurone-kito/idd-skill#3253) -- see `headObservedAt` for the deadline
   * clock (see module header). */
  headCommittedAt?: string | null;
  /** kurone-kito/idd-skill#3253: the earliest GitHub-recorded check-suite
   * `createdAt` for the current HEAD commit; anchors the deadline clock
   * independent of any IDD-specific marker (see module header), replacing
   * `headCommittedAt` above as the actual clock. */
  headObservedAt?: string | null;
  deadlineMinutes?: number;
  waiverMode?: string;
  waiverMaxValidity?: string;
  waiverCheckSelector?: string;
  // kurone-kito/idd-skill#3250: `ciGate.externalCheckWaivers.authorityPolicy`,
  // threaded to the consume-side authority check on the PRIMARY (non-auto)
  // waiver evidence call only -- the auto-waiver evidence call below stays
  // untouched, since every marker it can ever validate is exempt from this
  // check by construction (the #2657 self-referential-bootstrap-auto reason
  // token). Omitted by direct/unit callers resolves to the check's own
  // schema default (`owners-and-maintainers-only`) -- unlike `waiverMode`
  // above, there is no "off" state at this layer either;
  // `collectFromGitHub` always sources the real policy value.
  waiverAuthorityPolicy?: string;
  // kurone-kito/idd-skill#3250: resolves one waiver author's live
  // collaborator-permission outcome for the authority check above. No
  // default: omitting it while a marker reaches the check fails that
  // marker closed to `insufficientAuthority`; `collectFromGitHub` always
  // supplies `(login) => port.getCollaboratorPermission(login)`.
  resolveWaiverAuthority?: (
    authorLogin: string,
  ) => ExternalCheckWaiverAuthorityLookup | null;
  /** kurone-kito/idd-skill#2657: the current repository's `owner/repo`
   * full name, e.g. `kurone-kito/idd-skill`. Used only to verify a
   * candidate `self-referential-bootstrap-auto` waiver's `run-id:`
   * lookup resolves to a run hosted by THIS repository (condition (c),
   * `head_repository.full_name`) -- never trusted from the marker body
   * itself. Omitted/empty fails that check closed (no auto-waiver can
   * ever validate), the safe default. */
  repositoryFullName?: string;
  /** kurone-kito/idd-skill#2657 (Codex + Copilot review, PR #2895): this
   * repository's own configured `helperRuntime.profile`
   * (`.github/idd/config.json`), used only by
   * {@link resolveSelfReferentialTriggerFiles} to derive a
   * profile-appropriate self-referential-bootstrap-auto trigger-file
   * allowlist for a repository other than this source repository (which
   * always uses its own fixed
   * {@link SELF_REFERENTIAL_WAIVER_TRIGGER_FILES} list regardless of this
   * value). Omitted/unrecognized resolves to the two workflow paths
   * only, the safe default (never widens). */
  helperRuntimeProfile?: string;
  /** kurone-kito/idd-skill#4015: the logins whose approving review on the
   * current HEAD lets a pull request that touches a decision-rule trigger
   * file pass -- the configured `trustedMarkerActors` list itself, never
   * the widened `trustedMarkerLogins` set (which also folds in the viewer
   * and discovered collaborators). Omitted/empty means no approval can
   * count, the safe default. */
  decisionRuleApproverLogins?: readonly string[];
  /** #2353: whether an active `providerOutage.declarationTarget`
   * declaration exists for THIS gate's own selector, already resolved by
   * the caller (fetch, validity, actor authority -- see
   * `resolveProviderOutageDeclaration`). Purely additive and never itself
   * sufficient: the waiver escape-hatch computation below still requires
   * this PR's own `terminalUnavailable` state (never the deadline-only
   * opener) and a `waivableSelectors` match, mirroring the direct
   * per-pull-request waiver's own requirements exactly. Omitted/false (the
   * default) never relieves anything, unchanged pre-#2353 behavior. */
  outageDeclarationActive?: boolean;
  /** Bounded same-HEAD advisory reroll cap (#1511), `advisoryWait.same-
   * HeadRerollCap`. Defaults to {@link DEFAULT_ADVISORY_SAME_HEAD_REROLL_CAP}
   * when omitted or non-finite. */
  sameHeadRerollCap?: number;
  /** `advisoryWait.pendingWindow` in minutes, reused (not a new duration
   * knob) to bound how long a same-HEAD reroll request can stay "in
   * flight" before a caller may safely try again -- the same "bot is
   * pending a re-request" semantics AW3 already uses elsewhere. Defaults
   * to `DEFAULT_ADVISORY_PENDING_WINDOW_MINUTES` (advisory-wait-policy.mts)
   * when omitted or non-finite. */
  pendingWindowMinutes?: number;
  /** The configured `ciGate.externalChecks.waivable` selector list. A
   * waiver only counts when its own selector overlaps one of these
   * entries -- see the waiver escape-hatch computation below. */
  waivableSelectors?:
    | readonly { selector: string; matchMode?: string }[]
    | null;
  /** #1570/#1572: bounded per-PR-HEAD Copilot stall-recovery cycle cap,
   * threaded into `buildCopilotRecoverySummary`. Defaults to
   * {@link DEFAULT_ADVISORY_RECOVERY_CYCLE_CAP} when omitted or non-finite. */
  recoveryCycleCap?: number;
  /** #1570/#1572: 12h terminal-unavailability window in minutes, threaded
   * into `buildCopilotRecoverySummary`. Defaults to
   * {@link DEFAULT_ADVISORY_TERMINAL_WINDOW_MINUTES} when omitted or
   * non-finite. */
  terminalWindowMinutes?: number;
  // --- Forced-handoff / collaborator-marker-trust claim-resolution
  // parity (#1344) -- threaded straight into the `summarizeClaimValidation`
  // call below, matching `pre-merge-readiness.mts`'s own options exactly.
  // The first four gate an opt-in, off-by-default repository feature: each
  // is a no-op (today's exact behavior) when the caller omits it.
  /** `forcedHandoff.mode === "human-gated"` (default `disabled`, i.e.
   * `false`). Off by default; when on, a trusted forced-handoff marker on
   * the claim issue can transfer `activeClaim` to its successor. */
  forcedHandoffEnabled?: boolean;
  /** Authorizes a forced-handoff marker's `forced-by` actor -- mirrors
   * `pre-merge-readiness.mts`'s `isAuthorizedForcedHandoffActor`-backed
   * callback. Omitted/absent means every handoff is treated as
   * unauthorized (fail closed), same as `summarizeClaimValidation`'s own
   * default. */
  isAuthorizedForcedHandoff?: (forcedBy: string) => boolean;
  /** The current PR's own reference forms (`["1234", prUrl]`, typically),
   * so an `issue-plus-pr`-scoped handoff marker must name *this* PR to
   * transfer the claim. An empty/omitted list accepts any linked-PR
   * reference. */
  expectedLinkedPrs?: unknown[] | null;
  /** ISO timestamp of the PR's earliest commit -- the Part B (#1058)
   * allowance that still honors an `issue-only`-scoped handoff (no
   * `linked-pr` field) predating the PR, matching
   * `pre-merge-readiness.mts` exactly. `null`/omitted rejects every
   * `issue-only` handoff once `expectedLinkedPrs` is non-empty (fail
   * closed), same as `buildForcedHandoffEnableGate`'s own default. */
  prFirstCommitAt?: string | null;
  /** Configured `claimTiming.staleAge` (#1310), pre-parsed to milliseconds.
   * Unlike the four fields above, this is not gated behind an opt-in
   * feature flag -- it is an unconditional parity fix for an already-live,
   * orthogonal config value `pre-merge-readiness.mts` already applies.
   * Omitted keeps `summarizeClaimValidation`'s hardcoded 24h default,
   * which is also what a repository on the (also 24h) configured default
   * observes -- so this is only a behavior change for a repository that
   * has configured a non-default `claimTiming.staleAge`. */
  staleAgeMs?: number;
}

/** #2137: exact `reviewPolicy` values that skip Copilot / primary-bot
 * clauses. Mapped to the `applicability.reason` token so tests and
 * operators can tell which policy produced the short-circuit. The
 * `quiet-window` policy (roadmap #5654) waits in F2 instead, because a
 * CI event cannot wait out a quiet window. */
const REVIEW_POLICY_NOT_APPLICABLE_REASON = {
  'human-required': 'review-policy-human-required',
  'no-advisory': 'review-policy-no-advisory',
  'quiet-window': 'review-policy-quiet-window',
} as const;

/** Return the `not_applicable` reason for a human-only / no-advisory /
 * quiet-window `reviewPolicy`, or `null` when today's Copilot /
 * `primaryBotLogin` applicability should run. Exact enum match only:
 * absent, invalid, `copilot-advisory`, and `external-bot` all return
 * `null`. */
export function reviewPolicyNotApplicableReason(
  reviewPolicy: unknown,
):
  | (typeof REVIEW_POLICY_NOT_APPLICABLE_REASON)[keyof typeof REVIEW_POLICY_NOT_APPLICABLE_REASON]
  | null {
  if (
    reviewPolicy === 'human-required' ||
    reviewPolicy === 'no-advisory' ||
    reviewPolicy === 'quiet-window'
  ) {
    return REVIEW_POLICY_NOT_APPLICABLE_REASON[reviewPolicy];
  }
  return null;
}

/**
 * kurone-kito/idd-skill#2657: the fourth (path/head-sha/repo) and fifth
 * (event-type) trust conditions a `self-referential-bootstrap-auto`
 * waiver's `run-id:` field must resolve to, given an already-fetched (or
 * errored) `GET /repos/{owner}/{repo}/actions/runs/{run-id}` lookup
 * result. Pure and fail-closed: an absent/errored lookup, or any single
 * mismatching field, is `false`, never a thrown exception -- a
 * transient or malformed lookup must never widen trust. The event check
 * is the specific gap the 2026-09-11 hearing added: during
 * kurone-kito/idd-skill#2764 Phase 1, `idd-advisory-convergence.yml`
 * still declares both `pull_request` and `pull_request_target`, so a
 * same-repository PR editing the workflow YAML can still trigger a
 * `pull_request`-triggered run of it whose `path`/`head_sha`/
 * `head_repository.full_name` all satisfy the other three conditions.
 *
 * kurone-kito/idd-skill#2911: exported (was module-private) so
 * `pre-merge-readiness.mts`'s own stale-self-waiver merge blocker can
 * reuse this exact verification rather than reimplementing it -- see
 * that file's own doc comment on its `autoWaiverRunVerified` option
 * for the full call site. This remains the bearer-evidence check only
 * (proves the cited run has the right shape, not that it actually
 * posted the comment citing it -- kurone-kito/idd-skill#2912 tracks
 * closing that residual gap); callers still need their own
 * independent `touchesSelfReferentialAllowlist` precondition to keep
 * a forged-but-shape-valid citation from affecting an unrelated PR.
 */
export function verifySelfReferentialBootstrapWaiverRun(
  run:
    | {
        path?: string | null;
        headSha?: string | null;
        repositoryFullName?: string | null;
        event?: string | null;
      }
    | { error: string }
    | null
    | undefined,
  expected: {
    path: string;
    headSha: string;
    repositoryFullName: string;
  },
): boolean {
  if (!run || 'error' in run) {
    return false;
  }
  // kurone-kito/idd-skill#2657 (Copilot review, PR #2895): fail closed when
  // this invocation's own resolved repository identity is empty (e.g. a
  // caller upstream failed to resolve owner/repo) -- without this,
  // `String(undefined ?? '') === ''` would make an ABSENT expected
  // repository equal an absent `run.repositoryFullName` too (a run whose
  // own `head_repository` the Actions API reported as null), letting a
  // malformed/direct invocation validate an auto-waiver without proving
  // which repository actually ran it. `expected.path`/`expected.headSha`
  // need no equivalent guard: both are always non-empty by construction
  // (a hardcoded workflow-path constant and a regex-validated 40-hex SHA
  // respectively), so an empty `run` counterpart already fails those
  // comparisons on its own.
  if (!expected.repositoryFullName) {
    return false;
  }
  return (
    String(run.path ?? '') === expected.path &&
    String(run.headSha ?? '').toLowerCase() ===
      expected.headSha.toLowerCase() &&
    // kurone-kito/idd-skill#2657 (Copilot review, PR #2895): repository
    // owner/name identities are case-insensitive on GitHub -- normalize
    // both operands the same way headSha above (and
    // resolveSelfReferentialTriggerFiles's own origin-repository check)
    // already do, so a run reported back with different casing than
    // this invocation's own resolved repositoryFullName is not
    // incorrectly rejected.
    String(run.repositoryFullName ?? '').toLowerCase() ===
      expected.repositoryFullName.toLowerCase() &&
    run.event === 'pull_request_target'
  );
}

/** kurone-kito/idd-skill#2912: this gate's own self-waiver job id, as
 * reported by the GitHub Actions jobs API's `name` field (no `name:`
 * override in the workflow, so the reported name is literally the job
 * id) -- the job {@link verifySelfReferentialBootstrapWaiverProvenance}
 * requires proof of execution from. Declared as its own explicit
 * literal, mirroring {@link ADVISORY_CONVERGENCE_WORKFLOW_PATH}'s own
 * "kept in sync by hand with the YAML" convention; a dedicated test
 * pins both this and {@link SELF_REFERENTIAL_WAIVER_POST_STEP_NAME}
 * against the workflow file's own literal text. */
export const SELF_REFERENTIAL_WAIVER_JOB_ID =
  'idd-advisory-convergence-self-waiver';

/** kurone-kito/idd-skill#2912: the exact `name:` of the step, within
 * {@link SELF_REFERENTIAL_WAIVER_JOB_ID}, that actually posts a
 * self-referential-bootstrap-auto marker -- kept in sync by hand with
 * `.github/workflows/idd-advisory-convergence.yml`'s own "Post the
 * self-referential-bootstrap-auto waiver" step, the same convention as
 * {@link SELF_REFERENTIAL_WAIVER_JOB_ID} above. */
export const SELF_REFERENTIAL_WAIVER_POST_STEP_NAME =
  'Post the self-referential-bootstrap-auto waiver';

/**
 * kurone-kito/idd-skill#2912: whether the cited run's own jobs-API
 * evidence proves its {@link SELF_REFERENTIAL_WAIVER_JOB_ID} job actually
 * completed {@link SELF_REFERENTIAL_WAIVER_POST_STEP_NAME}, rather than
 * merely having the right run-level shape
 * ({@link verifySelfReferentialBootstrapWaiverRun}'s own job). This is
 * the binding step that closes the residual gap the module header notes
 * (#2657, round 16): a run whose own path/head-sha/repository/event all
 * check out does not by itself prove THAT run's own job posted THIS
 * specific comment -- a same-repository `pull_request`-triggered
 * workflow can discover a legitimate run's id via the public Actions API
 * and cite it in a forged marker. Requiring the post step's own
 * `conclusion: 'success'` AND that the marker's own `createdAt` falls
 * within that step's `[startedAt, completedAt]` execution window makes
 * this practically unforgeable: a forged marker would need the cited
 * run's post step to have actually run and succeeded at almost exactly
 * the moment the forged comment was created, which only the run's own
 * job -- not an unrelated, concurrently-running one -- controls. Pure
 * and fail-closed, matching {@link verifySelfReferentialBootstrapWaiverRun}'s
 * own contract: an absent/errored lookup, a non-`success` conclusion, or
 * a missing/unparseable window is always `false`, never a thrown
 * exception. */
function verifySelfReferentialBootstrapWaiverProvenance(
  jobLookup:
    | {
        conclusion?: string | null;
        startedAt?: string | null;
        completedAt?: string | null;
      }
    | { error: string }
    | null
    | undefined,
  markerCreatedAt: string,
): boolean {
  if (!jobLookup || 'error' in jobLookup) {
    return false;
  }
  if (jobLookup.conclusion !== 'success') {
    return false;
  }
  const startedAt = String(jobLookup.startedAt ?? '');
  const completedAt = String(jobLookup.completedAt ?? '');
  if (
    !isValidIsoTimestamp(markerCreatedAt) ||
    !isValidIsoTimestamp(startedAt) ||
    !isValidIsoTimestamp(completedAt)
  ) {
    return false;
  }
  const markerMs = Date.parse(markerCreatedAt);
  const startedMs = Date.parse(startedAt);
  const completedMs = Date.parse(completedAt);
  return markerMs >= startedMs && markerMs <= completedMs;
}

/** kurone-kito/idd-skill#2912 (round 2, extended round 3): the fixed
 * prefix of the Actions artifact name {@link SELF_REFERENTIAL_WAIVER_JOB_ID}'s
 * own posting job uploads immediately after successfully posting a
 * `self-referential-bootstrap-auto` marker, followed by the posted
 * comment's own decimal `id`, a literal `-`, and the SHA-256 hex digest
 * of that comment's exact posted body
 * ({@link digestExternalCheckWaiverMarkerBody}) -- e.g.
 * `idd-self-waiver-marker-123456789-<64 lowercase hex characters>`. Round
 * 2 named the artifact with the id alone; round 3 appends the body digest
 * because the id alone does not survive an in-place body edit (see
 * {@link verifySelfReferentialBootstrapWaiverArtifactBinding}'s own doc
 * comment for that exploit). Both fields live in the artifact's NAME,
 * never its content, so recovering them costs one `list artifacts` JSON
 * call per cited run id -- no zip download/extraction is needed. Kept in
 * sync by hand with `.github/workflows/idd-advisory-convergence.yml`'s
 * own "Upload the posted marker's provenance artifact" step (the `with:
 * name:` value there, not the preceding "Record the posted marker's
 * provenance" step that only stages the local file `actions/upload-artifact`
 * reads), the same convention {@link SELF_REFERENTIAL_WAIVER_JOB_ID} and
 * {@link SELF_REFERENTIAL_WAIVER_POST_STEP_NAME} already follow; a
 * dedicated test pins all three against the workflow file's own literal
 * text (both the repository-root copy and its `idd-template/` mirror). */
export const SELF_REFERENTIAL_WAIVER_ARTIFACT_NAME_PREFIX =
  'idd-self-waiver-marker-';

/**
 * kurone-kito/idd-skill#2912 (round 2, extended round 3): whether the
 * `.valid` marker `entry` under evaluation is one the cited run id's own
 * trusted {@link SELF_REFERENTIAL_WAIVER_JOB_ID} job execution actually
 * recorded posting, via the run-scoped Actions artifact
 * {@link SELF_REFERENTIAL_WAIVER_ARTIFACT_NAME_PREFIX} describes. This
 * is the binding step that closes a gap
 * {@link verifySelfReferentialBootstrapWaiverProvenance} alone cannot:
 * that check alone only proves the cited run's job succeeded and posted
 * SOME comment within a tight time window, never THIS EXACT comment --
 * a same-repository `pull_request`-triggered workflow (untrusted,
 * PR-controlled code, `issues: write`) can post a forged marker citing
 * a legitimate, concurrently-running `pull_request_target` run's id
 * inside that same window, wait for the genuine marker to post, and
 * then DELETE it (`issues: write` permits deleting ANY issue comment on
 * the repository, not only ones the deleting token itself authored) --
 * leaving the forged marker as the sole survivor of a plain "no
 * duplicate candidate currently visible" scan, which is exactly the
 * property this file's PRIOR round-1 uniqueness check depended on
 * (kurone-kito/idd-skill#2912, closed in round 2).
 *
 * Round 2's id-only binding had its own sibling gap (a Copilot review of
 * PR #2914's round-2 commit): `issues: write` also permits EDITING an
 * existing comment's body in place, preserving its `id` AND `createdAt`
 * while replacing the content -- an attacker could wait for the genuine
 * marker to post (its `id` becomes artifact-trusted), then rewrite that
 * SAME comment's body to a forged marker, which round 2's id-only check
 * would still accept. Round 3 closes this by binding to the PAIR
 * (comment `id`, SHA-256 digest of that comment's exact body) instead of
 * `id` alone -- see the module header's round-3 paragraph for the full
 * exploit and fix description.
 *
 * `entry` carries no comment `id`/body of its own (`ExternalCheckWaiverEvidence.valid`
 * is a shared type many other callers use unchanged), so this
 * correlates `entry.createdAt` back to `candidates` -- the SAME
 * `{id, createdAt, bodyDigest}` triples `collectFromGitHub` derived from
 * the identical raw comment scan that produced `entry` in the first
 * place -- and requires the match to be UNIQUE: two distinct candidates
 * sharing the same wall-clock second (a genuine marker and a same-window
 * forged sibling) is ambiguous and fails closed for both, never guesses
 * a winner. `createdAt` alone (not the full pair) still drives THIS
 * correlation step -- an edited body never changes `createdAt`, only
 * `id` uniquely names which live comment `entry` came from -- and the
 * uniquely-correlated candidate's OWN `(id, bodyDigest)` pair must then
 * appear in `trustedBindings` -- the cited run's own artifact-recorded
 * set.
 *
 * Because artifacts are scoped to the run that uploaded them by the
 * Actions runtime's own dedicated upload token (never the shared
 * `GITHUB_TOKEN` `permissions:` surface comments and check runs are
 * both mutable through), no unrelated run -- however it scopes its own
 * `permissions:` block -- can add, edit, or remove an entry from
 * `trustedBindings`. A forged OR edited comment's `(id, bodyDigest)`
 * pair therefore never appears there regardless of timing, deletion, or
 * in-place editing tricks; deleting the GENUINE comment only removes it
 * from `candidates` (a live re-fetch), which degrades this to "no
 * correlated candidate -- fail closed", never "the forged one wins". The
 * one residual: an attacker who additionally self-grants the broader,
 * repository-wide `actions: write` permission (distinct from `issues:
 * write`) could delete the genuine run's artifact through Actions' own
 * artifact-management endpoint, which still only degrades to "no
 * auto-waiver" (fail closed), never "a forged waiver validates" -- and
 * is outside the `issues: write`-scoped threat model this fix (and the
 * independent review findings that prompted both rounds) are all framed
 * against.
 *
 * Pure and fail-closed like every other verification function in this
 * file: an absent/empty `trustedBindings`, no unique correlated
 * candidate, or a correlated candidate whose `(id, bodyDigest)` pair is
 * not in `trustedBindings` are all `false`, never a thrown exception.
 */
function verifySelfReferentialBootstrapWaiverArtifactBinding(
  candidates:
    | { id: string; createdAt: string; bodyDigest: string }[]
    | undefined,
  trustedBindings: { id: string; bodyDigest: string }[] | undefined,
  entryCreatedAt: string,
): boolean {
  const bindingKey = (id: unknown, bodyDigest: unknown): string => {
    const normalizedId = String(id ?? '').trim();
    const normalizedDigest = String(bodyDigest ?? '')
      .trim()
      .toLowerCase();
    return normalizedId && normalizedDigest
      ? `${normalizedId}:${normalizedDigest}`
      : '';
  };
  const trusted = new Set(
    (trustedBindings ?? [])
      .map((binding) => bindingKey(binding?.id, binding?.bodyDigest))
      .filter((key) => key.length > 0),
  );
  if (trusted.size === 0) {
    return false;
  }
  const matches = (candidates ?? []).filter(
    (candidate) => candidate.createdAt === entryCreatedAt,
  );
  if (matches.length !== 1) {
    // Zero: no live candidate at all for this exact timestamp (e.g. the
    // genuine comment was deleted). More than one: two distinct comments
    // citing the same run id share the same wall-clock second -- fail
    // closed rather than guessing which one `entry` actually is.
    return false;
  }
  const key = bindingKey(matches[0]?.id, matches[0]?.bodyDigest);
  return key.length > 0 && trusted.has(key);
}

/**
 * kurone-kito/idd-skill#5507: true when the low-risk no-review waiver applies.
 * The primary bot has no Copilot review at all (`reviewFound` false, from
 * `resolveLatestCopilotReviewClause`), the primary bot is the default Copilot
 * bot, and the low-risk verdict is `low-risk` with a known, not-pending copilot
 * state. Re-checks every condition, so a caller cannot waive by passing only a
 * verdict. It is a pure function.
 */
function isLowRiskNoReviewWaiver(input: {
  reviewFound: boolean;
  primaryBotLogin: string;
  lowRiskTier: ReturnType<typeof lowRiskTierHead> | undefined;
}): boolean {
  return (
    !input.reviewFound &&
    isDefaultCopilotPrimary(input.primaryBotLogin) &&
    input.lowRiskTier?.tier === 'low-risk' &&
    input.lowRiskTier.copilotPending === false
  );
}

/**
 * Compute the deterministic advisory-convergence verdict from already-
 * fetched PR evidence. Pure (no I/O), so it is directly unit-testable with
 * fixtures -- mirrors `buildPreMergeReadinessSummary` /
 * `buildAdvisoryWaitSummary` in `protocol-helpers.mts`.
 */
export function computeAdvisoryConvergenceVerdict(
  inputs: AdvisoryConvergenceInputs,
  options: AdvisoryConvergenceOptions,
): AdvisoryConvergenceVerdict {
  const now = String(options.now ?? '');
  if (!isValidIsoTimestamp(now)) {
    throw new Error('now must be an ISO 8601 UTC timestamp');
  }
  // Lowercased before validating, so a mixed-/upper-case 40-hex SHA is
  // accepted (normalized), not rejected -- the error message below
  // describes the post-normalization shape, not a case restriction on the
  // input.
  const prHeadSha = String(inputs.prHeadSha ?? '').toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(prHeadSha)) {
    throw new Error('prHeadSha must be a 40-character hexadecimal commit SHA');
  }

  const primaryBotLogin =
    String(options.primaryBotLogin ?? '')
      .trim()
      .toLowerCase() || DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN;
  const trustedMarkerLogins = normalizeTrustedMarkerLogins(
    options.trustedMarkerLogins ?? [],
  );
  const reviews = inputs.reviews ?? [];
  const threads = inputs.threads ?? [];
  const comments = inputs.comments ?? [];
  const claimEvents = inputs.claimEvents ?? [];
  const reasons: string[] = [];
  const claim = summarizeClaimValidation(claimEvents, {
    trustedMarkerLogins,
    // #1344: parity with `pre-merge-readiness.mts`'s own
    // `summarizeClaimValidation` call -- see `AdvisoryConvergenceOptions`
    // for why each field is a no-op when the caller omits it.
    forcedHandoffEnabled: options.forcedHandoffEnabled === true,
    isAuthorizedForcedHandoff: options.isAuthorizedForcedHandoff,
    expectedLinkedPrs: options.expectedLinkedPrs ?? [],
    prFirstCommitAt: options.prFirstCommitAt ?? null,
    staleAgeMs: options.staleAgeMs,
  });
  const activeClaimId = claim.activeClaim?.claimId ?? '';
  const activeClaimSupersedes = claim.activeClaim?.supersedes ?? '';

  // `idd-claimed` narrows this gate to verified IDD-owned PRs; the default
  // `all-prs` behavior keeps the gate applicable everywhere else.
  const convergenceScope =
    options.convergenceScope === 'idd-claimed' ? 'idd-claimed' : 'all-prs';
  const prHeadRefName = String(options.prHeadRefName ?? '').trim();
  const activeClaimBranch = String(claim.activeClaim?.branch ?? '').trim();
  // #1686: evidence the CLI-collection layer computes over EVERY candidate
  // claim issue (not just whichever one -- if any -- ended up "active"), so
  // the applicability gate can tell a genuinely non-IDD PR apart from an
  // IDD-shaped PR whose claim linkage is currently broken. See each field's
  // own doc comment on `AdvisoryConvergenceInputs` for the full rationale.
  //
  // #1821: the TS type already requires both fields at compile time, but
  // that guard is erased at emit -- an untyped caller of the exported
  // `.mjs` (or a hand-written JS caller) can still pass `undefined` or a
  // non-boolean value through. Reject that here instead of silently
  // coercing it to `false`, matching this function's existing
  // error-handling convention for invalid inputs (see the `now` /
  // `prHeadSha` validation above).
  if (typeof inputs.claimMarkerHistoryPresent !== 'boolean') {
    throw new Error('claimMarkerHistoryPresent must be a boolean');
  }
  if (typeof inputs.claimCandidateAmbiguous !== 'boolean') {
    throw new Error('claimCandidateAmbiguous must be a boolean');
  }
  const claimMarkerHistoryPresent = inputs.claimMarkerHistoryPresent;
  const claimCandidateAmbiguous = inputs.claimCandidateAmbiguous;
  // #1906: read as `=== true` on both sides -- see each field's own doc
  // comment (`AdvisoryConvergenceInputs.prAuthorIsBot`,
  // `AdvisoryConvergenceOptions.exemptBotAuthoredPrs`) for why neither is
  // required-with-throw like the two claim-evidence booleans above.
  const exemptBotAuthoredPrs = options.exemptBotAuthoredPrs === true;
  const prAuthorIsBot = inputs.prAuthorIsBot === true;
  // #2137: honor reviewPolicy first. human-required / no-advisory /
  // quiet-window must not demand Copilot even on an `idd-claimed`
  // hybrid PR (that scope is the wrong substitute). Ready comes from the
  // existing `scopeNotApplicable` path, never a fake `converged`.
  const reviewPolicySkipReason = reviewPolicyNotApplicableReason(
    options.reviewPolicy,
  );
  const applicability: AdvisoryConvergenceApplicability = reviewPolicySkipReason
    ? {
        scope: convergenceScope,
        status: 'not_applicable',
        reason: reviewPolicySkipReason,
      }
    : convergenceScope === 'idd-claimed'
      ? !claim.activeClaimPresent
        ? claimCandidateAmbiguous
          ? {
              scope: convergenceScope,
              status: 'indeterminate',
              reason: 'idd-claimed-multiple-resolving-claim-candidates',
            }
          : claimMarkerHistoryPresent
            ? {
                scope: convergenceScope,
                status: 'indeterminate',
                reason: 'idd-claimed-claim-history-without-active-claim',
              }
            : {
                scope: convergenceScope,
                status: 'not_applicable',
                reason: 'idd-claimed-no-verified-linked-issue-claim',
              }
        : !prHeadRefName
          ? {
              scope: convergenceScope,
              status: 'applicable',
              reason: 'idd-claimed-head-branch-unavailable',
            }
          : !activeClaimBranch
            ? {
                scope: convergenceScope,
                status: 'applicable',
                reason: 'idd-claimed-linked-claim-branch-unavailable',
              }
            : activeClaimBranch !== prHeadRefName
              ? {
                  scope: convergenceScope,
                  status: 'indeterminate',
                  reason: 'idd-claimed-branch-mismatch',
                }
              : {
                  scope: convergenceScope,
                  status: 'applicable',
                  reason: 'idd-claimed-branch-matched',
                }
      : // #1906: opt-in bot-authored-PR exemption, `all-prs` scope only --
        // `idd-claimed` already resolves this exact PR shape to
        // `not_applicable` via its own `idd-claimed-no-verified-linked-
        // issue-claim` branch above, untouched by this addition.
        exemptBotAuthoredPrs && prAuthorIsBot && !claimMarkerHistoryPresent
        ? {
            scope: convergenceScope,
            status: 'not_applicable',
            reason: 'bot-authored-no-claim-history',
          }
        : {
            scope: convergenceScope,
            status: 'applicable',
            reason: 'all-prs',
          };
  // `scopeNotApplicable` keeps its pre-#1686 meaning EXACTLY -- `status ===
  // 'not_applicable'` only -- since it still gates the waiver-evidence
  // bookkeeping (`waived` below) and the unconditional `ready` pass for a
  // genuinely non-IDD PR. `scopeIndeterminate` is the new third state:
  // unlike `not_applicable`, it must NEVER let `ready` become true through
  // the ordinary convergence path (`converged` below is forced `false` for
  // it, same as `not_applicable` blocks evaluating convergence at all) --
  // only the existing deadline/terminal-plus-maintainer-waiver escape hatch
  // can still clear it (`waived` stays gated by `scopeNotApplicable` alone,
  // deliberately NOT `scopeBlocksConvergenceEval`, so a trusted maintainer
  // marker can still resolve an indeterminate verdict same as any other
  // non-converged one -- see the module header and PR discussion for why
  // hard-blocking indeterminate with no waiver escape at all would leave a
  // required check with no recovery path for a repository under
  // `required_approving_review_count: 0`).
  const scopeNotApplicable = applicability.status === 'not_applicable';
  const scopeIndeterminate = applicability.status === 'indeterminate';
  const scopeBlocksConvergenceEval = scopeNotApplicable || scopeIndeterminate;
  if (scopeIndeterminate) {
    reasons.push(
      `applicability is indeterminate (${applicability.reason}): this PR carries evidence of IDD claim activity but its claim linkage cannot be resolved cleanly -- repair the claim/PR-body linkage (or, for a confirmed benign case, have a trusted maintainer post an idd-external-check-waiver marker) before this check can converge`,
    );
  }

  // --- Clause 1: latest Copilot review is clean on the current HEAD -----
  const review = resolveLatestCopilotReviewClause(
    reviews,
    prHeadSha,
    primaryBotLogin,
  );
  // #5507: the low-risk no-review waiver. `rawPending` keeps the pre-waiver
  // value, which the sameHeadReroll terms read so the reroll evidence does
  // not change; `pending` is the effective value everywhere else.
  const lowRiskNoReviewWaiver = isLowRiskNoReviewWaiver({
    reviewFound: review.found,
    primaryBotLogin,
    lowRiskTier: inputs.lowRiskTier,
  });
  const rawPending = scopeBlocksConvergenceEval ? false : !review.matchesHead;
  const pending = lowRiskNoReviewWaiver ? false : rawPending;
  if (!scopeBlocksConvergenceEval && pending) {
    reasons.push(
      review.found
        ? `latest ${primaryBotLogin} review (commit ${review.commitId || '<unknown>'}) does not cover current HEAD ${prHeadSha}`
        : `${primaryBotLogin} has not reviewed this pull request yet`,
    );
  }

  // --- Clause 2: every current Copilot-authored thread is resolved or ---
  // --- validly dispositioned (reusing summarizeDispositionEvidenceForGate);
  // --- a pending-decision thread counts as resolved only when a trusted
  // --- account resolved it (Q1, #5546)
  const copilotThreadIds = classifyCopilotAuthoredThreadIds(
    threads,
    primaryBotLogin,
  );
  const advisoryBotLoginSet = new Set(
    normalizeTrustedMarkerLogins(options.advisoryBotLogins ?? []),
  );
  // Q1 (#5546): one permission lookup per login for this whole verdict,
  // shared by the Clause 2 filter and the latest-review filter below.
  const lookupResolverAuthority = memoizeAuthorityLookup(
    options.resolveWaiverAuthority,
  );
  const dispositionEvidence = summarizeDispositionEvidenceForGate(
    { comments, threads },
    {
      // `summarizeDispositionEvidenceForGate` requires a recognized
      // "IDD agent" login to accept an Accept/Reject/AMD marker as a fresh
      // disposition (see `hasFreshDisposition`). This gate has no separate
      // notion of "IDD agent" from "trusted marker actor" -- both mean the
      // same thing here (whoever is authorized to post operational markers
      // on this repo) -- so the trusted set is reused for both, avoiding an
      // extra CLI flag / config surface the issue does not ask for.
      iddAgentLogins: trustedMarkerLogins,
      trustedMarkerLogins,
      advisoryBotLogins: [...advisoryBotLoginSet],
      prHeadSha,
      prAuthorLogin: String(options.prAuthorLogin ?? '')
        .trim()
        .toLowerCase(),
      // Deliberately no `snapshotBoundaryAt`: this claim-independent gate has
      // no F2 review-watermark to anchor one to, and threading a sentinel
      // (e.g. `now`) through would make every resolved thread's feedback
      // trivially predate it -- silently turning the boundary-gated
      // ack-only-post-disposition classification (`classifyThreadAckOnly-
      // PostDisposition`, protocol-helpers.mts) into permanent dead code
      // instead of the deliberate carve-out it looks like. "Resolved is
      // sufficient" (below) is handled directly, without relying on that
      // classification at all, except for a thread that holds a pending
      // decision (Q1, #5546).
    },
  );
  // Q1 (#5546): the thread ids in `threads` as the evidence summary names
  // them (`id`, else `thread-N` by position), so a pending entry can be
  // matched back to the thread that carries its resolver. An id shared by
  // several threads is trusted only when every one of them was resolved by a
  // trusted account.
  const threadsById = new Map<string, ReviewThreadPayload[]>();
  threads.forEach((thread, index) => {
    const id = String(thread.id ?? '') || `thread-${index + 1}`;
    threadsById.set(id, [...(threadsById.get(id) ?? []), thread]);
  });
  const isResolvedByTrustedAccount = (id: string): boolean => {
    const matches = threadsById.get(id) ?? [];
    return (
      matches.length > 0 &&
      matches.every((thread) =>
        isTrustedThreadResolver(thread, {
          iddAgentLogins: new Set(trustedMarkerLogins),
          trustedMarkerLogins: new Set(trustedMarkerLogins),
          advisoryBotLogins: advisoryBotLoginSet,
          resolveAuthority: lookupResolverAuthority,
        }),
      )
    );
  };
  // Clause 2 per the issue: "resolved OR carries a valid disposition
  // marker." `missingThreads` (computed without a boundary, above) flags
  // BOTH an unresolved thread lacking a fresh marker AND a resolved thread
  // lacking one (`reason: 'missing-fresh-disposition'`) -- the latter is not
  // a Clause-2 blocker here, since resolution alone already satisfies it, so
  // only the genuinely unresolved entries count. The exception (Q1, #5546,
  // observed 2026-11-21 on PR #5302, where Copilot resolved a thread whose
  // newest IDD reply was `**Awaiting maintainer decision**`) is a resolved
  // thread that holds a pending decision: resolving it settles it only when a
  // trusted account did, because the pending reply is the open question and
  // the resolve button is not the decision.
  const isBlockingThread = (thread: {
    id?: string | null;
    isResolved?: boolean | null;
    reason?: string | null;
  }): boolean =>
    thread.isResolved === false ||
    (thread.reason === 'pending-decision' &&
      !isResolvedByTrustedAccount(String(thread.id ?? '')));
  const copilotBlocking = dispositionEvidence.missingThreads.filter(
    (thread) =>
      copilotThreadIds.has(String(thread.id ?? '')) && isBlockingThread(thread),
  );
  const resolvedPendingDecisionIds = copilotBlocking
    .filter(
      (thread) =>
        thread.reason === 'pending-decision' && thread.isResolved !== false,
    )
    .map((thread) => String(thread.id ?? ''));
  const threadClause: AdvisoryConvergenceThreadClause = {
    copilotThreadCount: copilotThreadIds.size,
    blockingIds: copilotBlocking.map((thread) => String(thread.id ?? '')),
    // #4306: `summarizeDispositionEvidenceForGate` tags a thread whose newest
    // IDD reply is a pending decision with its own reason.
    pendingDecisionIds: copilotBlocking
      .filter((thread) => thread.reason === 'pending-decision')
      .map((thread) => String(thread.id ?? '')),
    ...(resolvedPendingDecisionIds.length > 0
      ? { resolvedPendingDecisionIds }
      : {}),
    blockingCount: copilotBlocking.length,
    satisfied: copilotBlocking.length === 0,
  };

  // --- #2050: disposition-aware Clause 1 override -------------------------
  // The raw `review.satisfied` (review-clause.mts) is a purely mechanical
  // `matchesHead && itemCount === 0 && suppressedCount === 0` check, with no
  // awareness of whether a trusted actor already read and dispositioned
  // those findings -- computed here as a thin caller-side override instead
  // of inside `resolveLatestCopilotReviewClause` itself, since both halves
  // below need evidence (`threadClause`, `comments`, `trustedMarkerLogins`)
  // that pure, low-dependency function does not receive (and its OTHER
  // caller, `rerun-advisory-convergence.mts`, only ever reads `.matchesHead`,
  // never `.satisfied`, so this override cannot affect it).
  //
  // `hasValidReviewAck` (#2050 / #2056): true when a trusted `review-ack:`
  // marker's OWN GitHub `created_at` (never an embedded, agent-supplied
  // timestamp -- the same trust boundary `hasFreshDisposition`,
  // protocol-helpers.mts, and `summarizeSameHeadRerollMarkers` already
  // apply) postdates the latest primary-bot review's `submittedAt`, AND
  // the marker's embedded HEAD SHA equals the current PR HEAD. A single
  // whole-review acknowledgement, not a per-finding identifier scheme --
  // see the issue's "Decision" section for why.
  const hasValidReviewAck = resolveHasValidReviewAck(
    comments,
    trustedMarkerLogins,
    review.submittedAt,
    prHeadSha,
  );
  // `itemCountClauseSatisfied`: `itemCount === 0`, OR every thread THIS
  // SPECIFIC review opened is resolved or validly dispositioned (a pending-
  // decision thread counts as resolved only when a trusted account resolved
  // it, Q1, #5546). Bound to
  // `review.reviewId` (Copilot review, this PR: `classifyThreadIdsForReview`)
  // rather than reusing `threadClause` (Clause 2's PR-WIDE, review-agnostic
  // set) directly: `threadClause.satisfied` can be vacuously true from an
  // OLDER, already-dispositioned review's threads while the LATEST review's
  // own items have no thread representation at all -- a resolved-but-stale
  // thread must never stand in for the CURRENT review's own coverage. This
  // also naturally handles the #1719 incident shape (a "Comments suppressed
  // due to low confidence" item counted in `itemCount` but invisible to any
  // `reviewThreads` query): `latestReviewThreadIds` stays empty and
  // `itemCountClauseSatisfied` stays `false`.
  const latestReviewThreadIds = classifyThreadIdsForReview(
    threads,
    primaryBotLogin,
    review.reviewId,
  );
  const latestReviewBlocking = dispositionEvidence.missingThreads.filter(
    (thread) =>
      latestReviewThreadIds.has(String(thread.id ?? '')) &&
      isBlockingThread(thread),
  );
  // #2054 review (Copilot + CodeRabbit, independently): the thread-evidence
  // disjunct alone neither required a KNOWN itemCount, nor that the
  // NUMBER of this-review-originated threads actually covers every posted
  // item -- `itemCount: null` (unknown count), or `itemCount: 2` with only
  // ONE such thread, would otherwise satisfy this on "at least one resolved
  // thread exists," leaving other posted items unaccounted for.
  // `latestReviewThreadIds.size >= review.itemCount` requires as many
  // review-scoped threads as claimed items (each of the review's own
  // comments originates at most one thread, so this count can never
  // legitimately exceed `itemCount`, making `>=` and exact equality
  // equivalent in practice; `>=` is the more defensive form).
  // `review.itemCount !== null` fails closed on the unknown-count case,
  // matching this file's other missing-evidence guards (e.g.
  // `reviewItemCountKnownTerm` in the sameHeadReroll terms below).
  // #2056: the nonzero branch requires a positive integer before trusting
  // `>=` -- `itemCount: -1` with an empty thread set would otherwise
  // satisfy `0 >= -1` and report the review covered with no real thread
  // evidence. `itemCount === 0` stays the clean-review short-circuit.
  const itemCountClauseSatisfied =
    review.itemCount === 0 ||
    (review.itemCount !== null &&
      Number.isInteger(review.itemCount) &&
      review.itemCount > 0 &&
      latestReviewThreadIds.size >= review.itemCount &&
      latestReviewBlocking.length === 0);
  // #3942: a Previously missed item that names a file or line needs its own
  // stamped disposition, and a `review-ack` covers only the citation-free
  // items. `citationBreakdown` splits the count on the latest review, which
  // is the one `review.suppressedCount` reports; a body it cannot read counts
  // every item as cited (fail closed).
  const latestReviewIndex = findLatestCopilotReviewIndex(
    reviews,
    primaryBotLogin,
  );
  const citation = citationBreakdown(
    latestReviewIndex < 0 ? null : reviews[latestReviewIndex]?.body,
    review.suppressedCount,
  );
  const citedDispositionsSatisfied =
    countCitedItemDispositions(
      comments,
      trustedMarkerLogins,
      review.submittedAt,
    ) >= citation.citedCount;
  // `suppressedClauseSatisfied`: `suppressedCount === 0`, OR the citation-free
  // items are covered by a valid `review-ack` and every cited item by its own
  // disposition.
  const suppressedClauseSatisfied =
    review.suppressedCount === 0 ||
    ((citation.citationFreeCount === 0 || hasValidReviewAck) &&
      citedDispositionsSatisfied);
  // #3258 (Groom-hearing maintainer decision): a Copilot review body that
  // matches none of `classifyCopilotReviewBody`'s known shapes
  // (review-clause.mts / copilot-review-body.mts) is treated fail-closed --
  // Clause 1 stays unsatisfied until a valid trusted `review-ack` for HEAD
  // exists, the same `hasValidReviewAck` check `suppressedClauseSatisfied`
  // above already uses. `unrecognized` always reports `suppressedCount: 0`
  // (classifyCopilotReviewBody's own contract), so this term and
  // `suppressedClauseSatisfied` above are mutually exclusive on that
  // dimension -- this term is the ONLY thing that can fail an
  // otherwise-clean (`itemCount: 0`, `suppressedCount: 0`) review shaped
  // this way. Scoped to the Copilot default only: a configured non-Copilot
  // `primaryBotLogin` (the `external-bot` review policy, #2137) has no
  // known body shapes at all (that bot's reviews may legitimately have an
  // empty body, e.g. CodeRabbit's reply-only reviews), so this rule leaves
  // that case untouched, matching today's behavior.
  const isCopilotDefaultPrimaryBot =
    primaryBotLogin === DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN;
  const unrecognizedBodyBlocksClause =
    isCopilotDefaultPrimaryBot &&
    review.bodyShape === 'unrecognized' &&
    !hasValidReviewAck;
  // Copilot's "wasn't able to review any files" decline (copilot-review-body.mts)
  // is neither a finding nor an approval. It stays fail-closed like
  // `unrecognized` above: Clause 1 needs a valid trusted `review-ack`. Its
  // own terminal route (`COPILOT_UNAVAILABLE`, computed below) opens the
  // waiver without waiting for the terminal window.
  const copilotDeclineBlocksClause =
    isCopilotDefaultPrimaryBot &&
    review.bodyShape === 'decline-no-reviewable-files' &&
    !hasValidReviewAck;
  // #5507: the clauses other than the matching-head and item-count clauses.
  // The no-review waiver stands in for those two, so it needs only these.
  const reviewClausesExceptHeadAndItemCount =
    suppressedClauseSatisfied &&
    !unrecognizedBodyBlocksClause &&
    !copilotDeclineBlocksClause;
  const rawReviewSatisfied =
    review.matchesHead &&
    itemCountClauseSatisfied &&
    reviewClausesExceptHeadAndItemCount;
  const reviewSatisfied = lowRiskNoReviewWaiver
    ? reviewClausesExceptHeadAndItemCount
    : rawReviewSatisfied;

  // Clause 1's "review is not clean" reason is pushed here, after Clause 2's
  // `threadClause` and the disposition-aware overrides above are available
  // -- deliberately deferred from the `pending` check above (whose own `if`
  // already exhausts the pending case, so `reasons` order is unaffected:
  // pending and not-satisfied are mutually exclusive, and this still
  // precedes Clause 2's own thread-blocking reason below).
  //
  // #1719: reported adopter incident -- the primary bot's review on current
  // HEAD carried `itemCount: 1` while every visible GraphQL review thread
  // was already `isResolved: true`; the actual cause was a "Comments
  // suppressed due to low confidence" item embedded in the review's
  // top-level BODY TEXT rather than posted as a review thread -- it
  // contributes to `itemCount` but is invisible to any `reviewThreads`
  // query, so it can never be resolved the normal way, and nothing in this
  // gate's output pointed there. When zero Copilot-authored threads exist at
  // all, no thread query can explain a positive `itemCount` -- point
  // directly at the review body instead of leaving an agent to re-derive
  // this by hand a second time.
  //
  // #1880: a related but distinct incident shape -- the primary bot's
  // review on current HEAD carries `itemCount: 0` (zero POSTED comments)
  // while its top-level body still embeds a `Suppressed comments (N)`
  // block for a finding it chose not to post as a comment at all. The
  // #1719 branch above only fires when `itemCount > 0`, so this case fell
  // through to full convergence with an empty `reasons[]` until now (PR
  // #1875 commit 9711d404). `reviewSatisfied` is already gated on
  // `suppressedClauseSatisfied`, so `converged` is already correctly
  // `false` here -- this branch only supplies the explanation.
  //
  // #2050: `ackSuffix` names the recovery marker (not a profile-specific
  // command path -- adopters on a non-vendored profile run a different
  // `post-idd-marker` invocation) whenever a nonzero `suppressedCount` is
  // still unresolved for lack of a valid `review-ack` -- computed once,
  // shared by both branches below.
  const ackSuffix =
    (citation.citationFreeCount > 0 && !hasValidReviewAck
      ? '; post a trusted review-ack marker after this review to cover the suppressed comment(s)'
      : '') +
    (citedDispositionsSatisfied
      ? ''
      : `; reply to each of the ${citation.citedCount} suppressed item(s) that name a file or line with a stamped disposition (#3942)`);
  // #3258: named once, appended (never substituted) into whichever branch
  // below fires, so an unrecognized-body review that ALSO carries posted
  // items still reports its item count -- see the module-header rationale
  // on `unrecognizedBodyBlocksClause` above for why this term and the
  // `itemCount === 0 && suppressedCount > 0` branch immediately below are
  // mutually exclusive (an `unrecognized` shape always reports
  // `suppressedCount: 0`).
  const unrecognizedBodySuffix = unrecognizedBodyBlocksClause
    ? ' (this review also carries an unrecognized body shape, bodyShape: unrecognized -- a trusted review-ack is required regardless of thread disposition)'
    : '';
  if (!scopeBlocksConvergenceEval && !pending && !reviewSatisfied) {
    if (review.itemCount === 0 && review.suppressedCount > 0) {
      reasons.push(
        `latest ${primaryBotLogin} review on current HEAD carries ${review.suppressedCount} suppressed comment(s) not reflected in itemCount (posted comment count is 0) -- check the review body directly, since a suppressed finding is never posted as a comment or review thread${ackSuffix}`,
      );
    } else if (
      review.itemCount === 0 &&
      review.suppressedCount === 0 &&
      copilotDeclineBlocksClause
    ) {
      reasons.push(
        `latest ${primaryBotLogin} review on current HEAD is Copilot's "wasn't able to review any files" decline (bodyShape: decline-no-reviewable-files) -- a terminal decline for this head, not a review; treated as fail-closed until a trusted review-ack marker is posted for it`,
      );
    } else if (
      review.itemCount === 0 &&
      review.suppressedCount === 0 &&
      unrecognizedBodyBlocksClause
    ) {
      // #3258 (Groom-hearing maintainer decision): an otherwise-clean
      // review (0 posted items, 0 suppressed) whose body shape this gate
      // does not recognize at all -- named explicitly rather than falling
      // into the generic `itemCountReason` wording below, which would
      // read as a contradiction ("0 actionable items" yet not converged).
      reasons.push(
        `latest ${primaryBotLogin} review on current HEAD has a body shape this gate does not recognize (bodyShape: unrecognized) -- treated as fail-closed until a trusted review-ack marker is posted for it`,
      );
    } else {
      const itemCountReason =
        review.itemCount === null
          ? `latest ${primaryBotLogin} review on current HEAD carries an unknown number of actionable items (comment count unavailable)`
          : `latest ${primaryBotLogin} review on current HEAD carries ${review.itemCount} actionable item(s)`;
      // A review can carry both posted comments (itemCount > 0) AND a
      // suppressed-comments section at once; append a pointer to the
      // latter rather than silently dropping it from the reported reason.
      const suppressedSuffix =
        review.suppressedCount > 0
          ? ` (plus ${review.suppressedCount} suppressed comment(s) in the review body, not counted in itemCount)`
          : '';
      // #2050 / #2056: the "check the review body directly" pointer is for
      // items that have no review-thread representation at all -- zero
      // scoped threads, or a resolved/dispositioned partial set (a pending-
      // decision thread counts as resolved only when a trusted account resolved
      // it) whose
      // count is still below itemCount. When THIS review's own threads
      // exist but are still unresolved/undispositioned, the separate
      // `threadClause.satisfied` reason below already names those
      // blocking threads, so the body pointer would be a red herring.
      const uncoveredItemCount =
        review.itemCount !== null &&
        Number.isInteger(review.itemCount) &&
        review.itemCount > 0 &&
        latestReviewThreadIds.size < review.itemCount;
      const zeroThreadEvidence =
        uncoveredItemCount && latestReviewThreadIds.size === 0;
      const partialResolvedCoverage =
        uncoveredItemCount &&
        latestReviewThreadIds.size > 0 &&
        latestReviewBlocking.length === 0;
      const threadEvidenceGap = zeroThreadEvidence
        ? `no ${primaryBotLogin}-authored review-thread evidence accounts for them`
        : `only ${latestReviewThreadIds.size} of ${review.itemCount} items have ${primaryBotLogin}-authored review-thread evidence`;
      reasons.push(
        zeroThreadEvidence || partialResolvedCoverage
          ? `${itemCountReason}${suppressedSuffix}${ackSuffix}${unrecognizedBodySuffix} -- ${threadEvidenceGap}; check the review body directly for an item suppressed due to low confidence, which counts toward itemCount but never appears in reviewThreads`
          : `${itemCountReason}${suppressedSuffix}${ackSuffix}${unrecognizedBodySuffix}`,
      );
    }
  }
  if (!scopeBlocksConvergenceEval && !threadClause.satisfied) {
    // #4306: a pending-decision thread gets its own reason, so the agent does
    // not answer it with the stamped `**Accepted**` that settled it too early.
    const pendingDecisionIds = new Set(threadClause.pendingDecisionIds);
    const undecidedIds = threadClause.blockingIds.filter(
      (id) => !pendingDecisionIds.has(id),
    );
    if (undecidedIds.length > 0) {
      reasons.push(
        `${undecidedIds.length} ${primaryBotLogin}-authored review thread(s) are neither resolved nor validly dispositioned: ${undecidedIds.join(', ')}`,
      );
    }
    if (pendingDecisionIds.size > 0) {
      // Q1 (#5546): while the hold stays, a resolved thread whose resolver is
      // not confirmed as trusted cannot be cleared by waiting or replying, so
      // the reason says to reopen it. The sentence is unchanged when no pending
      // thread is resolved.
      const resolvedPendingSuffix =
        resolvedPendingDecisionIds.length > 0
          ? `; ${resolvedPendingDecisionIds.join(', ')} already resolved by an account not confirmed as a maintainer or trusted marker login, which does not settle a pending decision -- reopen ${resolvedPendingDecisionIds.length === 1 ? 'it' : 'them'} (GraphQL unresolveReviewThread) and keep the hold`
          : '';
      reasons.push(
        `${pendingDecisionIds.size} ${primaryBotLogin}-authored review thread(s) hold a pending decision, so a stamped **Accepted** does not settle them: ${[...pendingDecisionIds].join(', ')} -- the newest IDD reply carries **Awaiting maintainer decision**; wait for the maintainer, then post a settled reply and resolve${resolvedPendingSuffix}`,
      );
    }
  }

  // #1719: eligibility-relevant `dispositionEvidence` counters, exposed on
  // the report object -- see `AdvisoryConvergenceDispositionEvidence`'s doc
  // comment for why this is a narrow counters-only projection, not the same
  // shape as `pre-merge-readiness.mjs`'s own `dispositionEvidence` field.
  const dispositionEvidenceReport: AdvisoryConvergenceDispositionEvidence = {
    missingRegularCommentCount: dispositionEvidence.missingRegularCommentCount,
    missingThreadCount: dispositionEvidence.missingThreadCount,
  };

  const converged =
    !scopeBlocksConvergenceEval &&
    !pending &&
    reviewSatisfied &&
    threadClause.satisfied;

  // --- Same-HEAD advisory reroll evidence (#1511) ------------------------
  // Purely additive: `converged` above is already final and is never
  // recomputed or referenced below this point -- see the module header and
  // the "sameHeadReroll never affects converged/ready" test.
  // `dispositionEvidence.missingRegularCommentCount` reuses the SAME
  // evidence F2's own separate "missingRegularComments.length == 0"
  // condition already reads -- an ad hoc regular PR comment (not part of
  // a review thread) can still be an unaddressed, possibly-PATH-A item
  // even when every Copilot-authored THREAD is resolved/dispositioned (a
  // pending-decision thread counts as resolved only when a trusted account
  // resolved it).
  // Without this, `eligible` could fire while genuine triage work is
  // still outstanding, spending a bounded reroll attempt on a HEAD that
  // was not actually done yet -- and if the bot does not answer quickly,
  // that attempt is permanently consumed before the real blocker is even
  // cleared (PR #1517 review).
  //
  // #1719: each of the seven eligibility terms above is ALSO computed as
  // its own named boolean, paired with a stable token in
  // `sameHeadRerollTerms` -- `sameHeadRerollEligible` (`.every()`) and
  // `sameHeadRerollIneligibleReasons` (`.filter().map()`) are BOTH derived
  // from that one array, so they cannot disagree; a term added to the
  // conjunction without a paired token here would be a compile-time
  // array-literal edit, not a
  // hand-maintained parallel expression. `reviewItemCountPositiveTerm` is
  // deliberately written as "unknown counts as satisfied"
  // (`itemCount === null || itemCount > 0`), not the bare `itemCount > 0`
  // the original two-line conjunct implied standalone: this keeps the two
  // item-count terms mutually exclusive in `ineligibleReasons` (an unknown
  // count reports ONLY `review-item-count-unknown`, never also
  // `review-item-count-not-positive`), while `reviewItemCountKnownTerm &&
  // reviewItemCountPositiveTerm` together still reduce to exactly the
  // original `itemCount !== null && itemCount > 0` conjunct.
  // #1880: `reviewItemCountPositiveTerm` ALSO counts `suppressedCount > 0`
  // as "positive" -- `itemCount` and `suppressedCount` are both read from
  // the SAME static review snapshot (never updated by later disposition
  // activity, same as `itemCount`'s own doc comment on
  // `AdvisoryConvergenceReviewClause`), so a suppressed-only block is the
  // identical "nothing else can clear this except a fresh review" shape
  // #1511's reroll exists for. The token's FAILURE condition stays exactly
  // as precise as before: `REVIEW_ITEM_COUNT_NOT_POSITIVE` now fires only
  // when itemCount is a known 0 AND suppressedCount is also 0 -- i.e.
  // genuinely nothing (posted or suppressed) to reroll for, still an
  // accurate reading of the existing token name/doc row.
  // #1686: `indeterminate` now also disqualifies a same-HEAD reroll --
  // offering to reroll Copilot is pointless while the underlying claim
  // linkage itself is broken/ambiguous, so this term (and its
  // `SCOPE_NOT_APPLICABLE` token; see that token's doc row in
  // docs/idd-helper-scripts.md) fires for either non-`applicable` status.
  const scopeApplicableTerm = !scopeBlocksConvergenceEval;
  // #5507: both reroll terms below read the pre-waiver values (`rawPending`,
  // `rawReviewSatisfied`), so the no-review waiver does not change the reroll
  // evidence.
  const reviewNotPendingTerm = !rawPending;
  const threadsSatisfiedTerm = threadClause.satisfied;
  const noMissingRegularCommentsTerm =
    dispositionEvidence.missingRegularCommentCount === 0;
  const reviewItemCountKnownTerm = review.itemCount !== null;
  const reviewItemCountPositiveTerm =
    review.itemCount === null ||
    review.itemCount > 0 ||
    review.suppressedCount > 0;
  // #2056: a valid review-ack can make `reviewSatisfied` true while
  // `suppressedCount` stays positive -- without this term, eligible /
  // requestable would still tell a caller to spend an AW6 reroll on a
  // review that is already covered. Scoped to ack-based satisfaction
  // (`reviewSatisfied && hasValidReviewAck`) so a clean `itemCount: 0`
  // review still reports ONLY `review-item-count-not-positive`.
  const notAlreadySatisfiedViaReviewAckTerm = !(
    rawReviewSatisfied &&
    (hasValidReviewAck ||
      (citation.citedCount > 0 && citedDispositionsSatisfied))
  );
  const sameHeadRerollTerms: {
    token: SameHeadRerollIneligibleReasonToken;
    satisfied: boolean;
  }[] = [
    {
      token: SAME_HEAD_REROLL_INELIGIBLE_REASON.SCOPE_NOT_APPLICABLE,
      satisfied: scopeApplicableTerm,
    },
    {
      token: SAME_HEAD_REROLL_INELIGIBLE_REASON.REVIEW_PENDING,
      satisfied: reviewNotPendingTerm,
    },
    {
      token: SAME_HEAD_REROLL_INELIGIBLE_REASON.UNRESOLVED_COPILOT_THREADS,
      satisfied: threadsSatisfiedTerm,
    },
    {
      token:
        SAME_HEAD_REROLL_INELIGIBLE_REASON.MISSING_REGULAR_COMMENT_DISPOSITION,
      satisfied: noMissingRegularCommentsTerm,
    },
    {
      token: SAME_HEAD_REROLL_INELIGIBLE_REASON.REVIEW_ITEM_COUNT_UNKNOWN,
      satisfied: reviewItemCountKnownTerm,
    },
    {
      token: SAME_HEAD_REROLL_INELIGIBLE_REASON.REVIEW_ITEM_COUNT_NOT_POSITIVE,
      satisfied: reviewItemCountPositiveTerm,
    },
    {
      token:
        SAME_HEAD_REROLL_INELIGIBLE_REASON.ALREADY_SATISFIED_VIA_REVIEW_ACK,
      satisfied: notAlreadySatisfiedViaReviewAckTerm,
    },
  ];
  const sameHeadRerollEligible = sameHeadRerollTerms.every(
    (term) => term.satisfied,
  );
  const sameHeadRerollIneligibleReasons = sameHeadRerollTerms
    .filter((term) => !term.satisfied)
    .map((term) => term.token);
  const sameHeadRerollCap =
    Number.isInteger(options.sameHeadRerollCap) &&
    Number(options.sameHeadRerollCap) > 0
      ? Number(options.sameHeadRerollCap)
      : DEFAULT_ADVISORY_SAME_HEAD_REROLL_CAP;
  const pendingWindowMinutesForReroll =
    Number.isFinite(options.pendingWindowMinutes) &&
    Number(options.pendingWindowMinutes) > 0
      ? Number(options.pendingWindowMinutes)
      : DEFAULT_ADVISORY_PENDING_WINDOW_MINUTES;
  const rerollMarkers = summarizeSameHeadRerollMarkers(
    comments,
    prHeadSha,
    trustedMarkerLogins,
  );
  // A fresh primary-bot review submitted AT OR AFTER the latest reroll
  // marker's own GitHub `created_at` means that request has already been
  // answered -- regardless of what the fresh review's itemCount turned out
  // to be (a "1 -> 3" surprise is still an answer; it is simply not a
  // converging one, and the normal E1/E4 triage path handles it, never this
  // evidence). `>=`, not `>`: the marker's `created_at` comes from the REST
  // comments endpoint while the review's `submittedAt` is fetched
  // separately via GraphQL, so an equal recorded server timestamp (e.g.
  // both landing in the same second) must still count as answered -- a
  // strict `>` would otherwise wait out the full pending window on a tie
  // that already represents a genuine response (PR #1517 review). A
  // missing/invalid `submittedAt` fails closed toward "not yet answered"
  // (never toward a false "landed"), same direction as `isValidIsoTimestamp`
  // guards elsewhere in this file.
  const hasFreshReviewSinceLastReroll =
    rerollMarkers.latestAt !== '' &&
    isValidIsoTimestamp(review.submittedAt) &&
    Date.parse(review.submittedAt) >= Date.parse(rerollMarkers.latestAt);
  const rerollElapsedMinutes =
    rerollMarkers.latestAt !== ''
      ? minutesBetween(rerollMarkers.latestAt, now)
      : 0;
  // Bounding "in flight" by the same advisoryWait.pendingWindow the AW3
  // decision table already uses for "bot is pending a re-request" (no new
  // duration knob) is what makes resume/restart exact: an old, never-
  // answered reroll self-describes as no-longer-in-flight once the window
  // elapses, instead of blocking a retry forever if the bot goes silent.
  const sameHeadRerollInFlight =
    !scopeBlocksConvergenceEval &&
    rerollMarkers.latestAt !== '' &&
    !hasFreshReviewSinceLastReroll &&
    rerollElapsedMinutes < pendingWindowMinutesForReroll;
  const sameHeadRerollExhausted = rerollMarkers.count >= sameHeadRerollCap;
  const sameHeadReroll: AdvisoryConvergenceSameHeadReroll = {
    eligible: sameHeadRerollEligible,
    ineligibleReasons: sameHeadRerollIneligibleReasons,
    count: rerollMarkers.count,
    cap: sameHeadRerollCap,
    exhausted: sameHeadRerollExhausted,
    latestAt: rerollMarkers.latestAt,
    inFlight: sameHeadRerollInFlight,
    requestable:
      sameHeadRerollEligible &&
      !sameHeadRerollExhausted &&
      !sameHeadRerollInFlight,
  };

  // --- Deadline clock, anchored on the current HEAD commit's earliest ---
  // --- GitHub-recorded check suite (kurone-kito/idd-skill#3253) ---------
  const deadlineMinutes = Number.isFinite(options.deadlineMinutes)
    ? Number(options.deadlineMinutes)
    : DEFAULT_ADVISORY_CONVERGENCE_DEADLINE_MINUTES;
  const headCommittedAt = String(options.headCommittedAt ?? '');
  const headObservedAt = String(options.headObservedAt ?? '');
  const elapsedMinutes = isValidIsoTimestamp(headObservedAt)
    ? minutesBetween(headObservedAt, now)
    : null;
  const deadlinePassed =
    elapsedMinutes !== null && elapsedMinutes >= deadlineMinutes;
  const deadline: AdvisoryConvergenceDeadline = {
    minutes: deadlineMinutes,
    headCommittedAt,
    headObservedAt,
    elapsedMinutes,
    passed: deadlinePassed,
  };

  // --- Terminal Copilot-unavailability evidence (#1570/#1572) ------------
  // Reuses `review.commitId` (Clause 1's absolute-latest Copilot review, `''`
  // when none exists) as the `lastCopilotCommit` input -- the same fetched
  // evidence, no separate lookup. Purely additive: computed unconditionally,
  // reported in its own `terminal` field (never merged into `deadline`
  // above), and -- per `buildCopilotRecoverySummary`'s own contract --
  // `state: "COPILOT_UNAVAILABLE"` is waiver *eligibility* only. It is
  // structurally impossible for `terminal` alone to set `converged`/`ready`:
  // see the waiver-gate and `ready` computation below, both of which require
  // a valid waiver in addition to `terminalUnavailable`.
  // Note: `pre-merge-readiness.mts` resolves `lastCopilotCommit` differently
  // (submittedAt-sorted via `findLastCopilotReviewCommit`, not fetch-order
  // `.at(-1)`), so under a force-push/revert ordering the two gates could
  // disagree on terminal state. Tolerable by construction: both gates must
  // independently pass to merge, so any disagreement fails closed (the
  // stricter side blocks; a waiver resolves it) -- never an unsafe merge.
  const recoveryCycleCap =
    Number.isFinite(options.recoveryCycleCap) &&
    Number(options.recoveryCycleCap) > 0
      ? Number(options.recoveryCycleCap)
      : DEFAULT_ADVISORY_RECOVERY_CYCLE_CAP;
  const terminalWindowMinutesOption =
    Number.isFinite(options.terminalWindowMinutes) &&
    Number(options.terminalWindowMinutes) > 0
      ? Number(options.terminalWindowMinutes)
      : DEFAULT_ADVISORY_TERMINAL_WINDOW_MINUTES;
  const terminal = buildCopilotRecoverySummary(
    {
      comments,
      prHeadSha,
      lastCopilotCommit: review.commitId,
      // The decline names this head, so `review.commitId` equals the head. It
      // must not read as a completed review, so the flag routes it to terminal.
      copilotDeclinedHead:
        isCopilotDefaultPrimaryBot &&
        review.bodyShape === 'decline-no-reviewable-files' &&
        review.matchesHead,
    },
    {
      now,
      trustedMarkerLogins,
      claimId: activeClaimId,
      agentId: claim.activeClaim?.agentId ?? '',
      recoveryCycleCap,
      terminalWindowMinutes: terminalWindowMinutesOption,
    },
  );
  const terminalUnavailable = terminal.state === 'COPILOT_UNAVAILABLE';

  // --- Waiver escape hatch (reachable once the deadline has passed, or ---
  // --- once terminal Copilot unavailability is proven -- either one ------
  // --- independently opens the SAME waiver-evidence check below) ---------
  const waiverMode = String(options.waiverMode ?? 'disabled');
  const waiverCheckSelector =
    String(options.waiverCheckSelector ?? '').trim() ||
    ADVISORY_CONVERGENCE_CHECK_SELECTOR;
  let validWaiverCount = 0;
  // #2353: default when the enclosing precondition never opens -- no
  // declaration relief can apply before the SAME precondition the direct
  // waiver above requires has opened.
  let outageRelief = {
    relieved: false,
    reason: 'waiver precondition not open',
  };
  if (
    !converged &&
    (deadlinePassed || terminalUnavailable) &&
    waiverMode === 'maintainer-authorized'
  ) {
    const waiverEvidence = summarizeExternalCheckWaivers(comments, {
      prHeadSha,
      activeClaimId,
      activeClaimSupersedes,
      trustedMarkerLogins,
      now,
      // The REAL configured `ciGate.externalChecks.waivable` list (not a
      // hardcoded single-entry override for this gate's own selector):
      // respects the existing two-dimensional waiver opt-in
      // (`externalCheckWaivers.mode` AND a per-check `waivable`
      // registration) instead of silently making this gate waivable the
      // moment ANY external check is opted into waiver mode (see PR #1343
      // review). An absent/empty list waives nothing, matching
      // `summarizeExternalCheckWaivers`'s own "empty list waives nothing"
      // contract.
      waivableSelectors: [...(options.waivableSelectors ?? [])],
      maxValidity: String(options.waiverMaxValidity ?? 'PT24H'),
      // Explicit rather than relying solely on the enclosing `if`'s
      // `waiverMode === 'maintainer-authorized'` guard above (Copilot
      // review, PR #2895): a future refactor that loosens that guard
      // without noticing this implicit dependency could otherwise
      // silently reopen this call's own mode gate. Matches the
      // auto-waiver call below, which already passes this explicitly.
      mode: waiverMode,
      // kurone-kito/idd-skill#3250: NOT threaded into the auto-waiver call
      // below -- every marker it can validate carries the #2657
      // self-referential-bootstrap-auto reason token, which the check
      // exempts by construction, so wiring it there would only add a
      // pointless permission lookup.
      authorityPolicy: String(
        options.waiverAuthorityPolicy ?? 'owners-and-maintainers-only',
      ),
      resolveAuthority: options.resolveWaiverAuthority,
      loopMembership: inputs.loopMembership,
    });
    // Even when the configured list makes SOME check waivable, only count a
    // waiver whose own marker selector is THIS gate's selector -- a valid
    // waiver for an unrelated external check must never satisfy this one.
    // The SAME evidence collection satisfies either precondition above: a
    // maintainer posts one waiver marker for this selector/HEAD/claim, and
    // whichever precondition (ordinary deadline, or terminal eligibility)
    // is currently open consumes it -- see the `ready` computation below,
    // which still requires the precondition it corresponds to.
    validWaiverCount = waiverEvidence.valid.filter(
      (entry) => entry.checkSelector === waiverCheckSelector,
    ).length;

    // #2353: a repository-scoped `providerOutage.declarationTarget`
    // declaration substitutes for a per-pull-request waiver marker on THIS
    // selector, gated by the SAME enclosing precondition as the direct
    // waiver above, plus `evaluateProviderOutageRelief`'s own additional
    // requirement that THIS pull request's own terminal-unavailable state
    // independently holds -- never the deadline-only opener, even though
    // the deadline path can also reach this branch. A declaration active
    // only under a passed deadline (no proven terminal state) therefore
    // still yields `relieved: false` here, by that function's own contract.
    outageRelief = evaluateProviderOutageRelief({
      declarationActive: options.outageDeclarationActive === true,
      prTerminalUnavailable: terminalUnavailable,
      requestedSelector: waiverCheckSelector,
      waivableSelectors: [...(options.waivableSelectors ?? [])],
    });
  }
  // --- Self-referential-bootstrap-auto waiver (kurone-kito/idd-skill#2657) -
  // --- Evaluated UNCONDITIONALLY -- never gated behind
  // `deadlinePassed`/`terminalUnavailable` the way the ordinary waiver
  // below is. This is the 2026-09-11 hearing's fix for the 2026-09-10
  // self-cancellation bug: a waiver whose validity window shares
  // `deadlinePassed`'s own anchor/duration is always already expired by
  // the time it would ever be read through that same gated branch.
  // Computed BEFORE the `waiver` object below so its own outcome can be
  // reported there (Copilot review, PR #2895: a `ready: true` verdict
  // reached solely through this path previously exposed no field
  // explaining why, contradicting the published `ready` formula).
  //
  // A SECOND `summarizeExternalCheckWaivers` call, identical to the
  // primary call below in every option except `trustedMarkerLogins` --
  // which is extended to include `github-actions[bot]` for THIS call
  // only. The primary call's own `trustedMarkerLogins` binding is never
  // reassigned, so this can never widen trust for an ordinary
  // person-authored waiver. `mode` is threaded through identically: an
  // adopter with `ciGate.externalCheckWaivers.mode` not
  // `maintainer-authorized` gets no automated waiver either, matching
  // the manual flow.
  const autoWaiverEvidence = summarizeExternalCheckWaivers(comments, {
    prHeadSha,
    activeClaimId,
    activeClaimSupersedes,
    trustedMarkerLogins: [...trustedMarkerLogins, 'github-actions[bot]'],
    now,
    waivableSelectors: [...(options.waivableSelectors ?? [])],
    maxValidity: String(options.waiverMaxValidity ?? 'PT24H'),
    mode: waiverMode,
    // kurone-kito/idd-skill#2657 (Codex review, PR #2895): one of exactly
    // three authorized call sites (kurone-kito/idd-skill#2911 added the
    // third, in pre-merge-readiness.mts's own stale-self-waiver merge
    // blocker) -- see `allowSelfReferentialBootstrapAuto`'s own doc
    // comment in protocol-helpers.mts for the full list and why every
    // other caller must leave this unset. This one is the GATE decision
    // (feeds `autoWaiverValid` directly below), paired with the
    // independent run-id/event-type/HEAD/repository/changed-file
    // verification that follows.
    allowSelfReferentialBootstrapAuto: true,
    loopMembership: inputs.loopMembership,
  });
  const autoWaiverRepositoryFullName = String(
    options.repositoryFullName ?? '',
  ).trim();
  // kurone-kito/idd-skill#2657 (Codex review, PR #2895): independently
  // verify the PR's own diff actually touches the committed allowlist,
  // rather than trusting the posting job's own internal check to have
  // enforced it -- see `AdvisoryConvergenceInputs.changedFilePaths`'s
  // doc comment for the exact bypass this closes. This is a hard
  // precondition on `autoWaiverValid` below, independent of the four
  // run-id trust conditions.
  const selfReferentialTriggerFiles = resolveSelfReferentialTriggerFiles(
    options.helperRuntimeProfile,
    autoWaiverRepositoryFullName,
  );
  const touchesSelfReferentialAllowlist = (inputs.changedFilePaths ?? []).some(
    (path) => selfReferentialTriggerFiles.includes(path),
  );
  // kurone-kito/idd-skill#4015: a diff that touches a decision-rule file
  // never receives the auto-waiver, even when it also touches a bootstrap
  // file. It passes only through a converged review, a trusted
  // maintainer's approval of the current HEAD (`decisionRuleApprovalValid`
  // below), or the maintainer-authorized waiver after the deadline or
  // while Copilot is terminally unavailable.
  const decisionRuleFiles = resolveSelfReferentialDecisionRuleFiles(
    autoWaiverRepositoryFullName,
  );
  const touchedDecisionRuleFiles = decisionRuleFiles.filter((path) =>
    (inputs.changedFilePaths ?? []).includes(path),
  );
  const decisionRuleFilesTouched = touchedDecisionRuleFiles.length > 0;
  // Defense in depth: the trust-set extension above already scopes the
  // call to one login, but a marker's `reason`/`runId` are still
  // attacker-shaped input from that login's own comment body, so this
  // filters the specific marker kind within it rather than trusting
  // every `github-actions[bot]`-authored waiver of any reason.
  //
  // kurone-kito/idd-skill#2657 (Copilot review, PR #2895, round 10):
  // additionally blocked when `scopeIndeterminate` AND no active claim
  // resolves (`!claim.activeClaimPresent`) -- NOT `scopeIndeterminate`
  // alone, which would also block the `idd-claimed-branch-mismatch`
  // sub-case a prior test already pins as intentionally still
  // auto-waivable ("#1686 path 3 symmetry"): that sub-case's own real,
  // bindable `activeClaimId` means an accepted marker there is bound to
  // a KNOWN, exactly-matched claim, not the `none` sentinel -- no
  // safeguard to bypass. The two sub-cases this DOES need to block
  // (`idd-claimed-multiple-resolving-claim-candidates` and
  // `idd-claimed-claim-history-without-active-claim`) both fall under
  // `!claim.activeClaimPresent`, where the CONSUMER's own claim
  // resolution reports an empty active claim, same as a genuinely
  // claimless PR -- letting a `none`-bound auto-bootstrap marker
  // validate through the unconditional auto-waiver branch there would
  // bypass the `scopeIndeterminate` human-review requirement with no
  // human judgment involved at all, unlike the ordinary
  // maintainer-authorized waiver (which intentionally CAN resolve
  // `scopeIndeterminate`, per that path's own gating on
  // `scopeNotApplicable` alone -- a human maintainer's explicit judgment
  // call, not a mechanical one). `all-prs` scope (the default) never
  // produces `scopeIndeterminate` at all, so this is a no-op there.
  // kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 16): the
  // round 10 guard just above only ever fires when `scopeIndeterminate`
  // can be non-trivially true, which per its own doc comment never
  // happens under `all-prs` scope (this repository's own configured
  // default) -- so it provides NO protection there against the exact
  // same "multiple linked issues expose active claims" ambiguity
  // `selectLinkedIssueCandidate` (`external-check-waiver.mts`) refuses
  // to auto-post a marker for in the first place. Without this, a
  // forged `claim-id:none` marker citing a legitimate, concurrently
  // running `pull_request_target` run's id (the run-id check alone
  // verifies only that CITED run's own metadata, not that it actually
  // posted this comment -- the general form of that gap is closed by
  // `verifySelfReferentialBootstrapWaiverProvenance` and
  // `verifySelfReferentialBootstrapWaiverArtifactBinding` below,
  // kurone-kito/idd-skill#2912; this `claimCandidateAmbiguous` guard is
  // independent defense-in-depth for
  // the SPECIFIC claim-ambiguity shape, not a substitute for either)
  // could validate on such a PR even though the legitimate posting
  // helper would have refused to post ANY marker for it.
  // `claimCandidateAmbiguous` is the SAME signal the producer
  // uses (`classifyClaimCandidateAmbiguity`), independent of
  // `convergenceScope`, so gate on it directly here too rather than
  // only through the scope-specific check above.
  const autoWaiverValid =
    !scopeNotApplicable &&
    !(scopeIndeterminate && !claim.activeClaimPresent) &&
    !claimCandidateAmbiguous &&
    touchesSelfReferentialAllowlist &&
    !decisionRuleFilesTouched &&
    autoWaiverEvidence.valid.some(
      (entry) =>
        entry.checkSelector === waiverCheckSelector &&
        entry.reason === SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON &&
        entry.authorLogin === 'github-actions[bot]' &&
        entry.runId !== '' &&
        verifySelfReferentialBootstrapWaiverRun(
          inputs.autoWaiverRunLookups?.[entry.runId],
          {
            path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
            headSha: prHeadSha,
            repositoryFullName: autoWaiverRepositoryFullName,
          },
        ) &&
        // kurone-kito/idd-skill#2912: prove the cited run's OWN job
        // posted THIS comment, not merely that some run with the right
        // shape exists -- see `verifySelfReferentialBootstrapWaiverProvenance`'s
        // own doc comment for the gap this closes.
        verifySelfReferentialBootstrapWaiverProvenance(
          inputs.autoWaiverRunJobLookups?.[entry.runId],
          entry.createdAt,
        ) &&
        // kurone-kito/idd-skill#2912 (round 2, extended round 3): prove
        // the cited run's own trusted execution positively recorded
        // posting THIS EXACT comment, by id AND body content (via a
        // run-scoped Actions artifact only that run's own upload token
        // could have created), not merely that no OTHER candidate
        // currently happens to be visible (round 1) or that some
        // candidate with a matching id exists regardless of whether its
        // body was since edited in place (round 2) -- see
        // `verifySelfReferentialBootstrapWaiverArtifactBinding`'s own
        // doc comment for the comment-deletion and edit-in-place
        // forgeries this closes.
        verifySelfReferentialBootstrapWaiverArtifactBinding(
          inputs.autoWaiverRunIdCandidates?.[entry.runId],
          inputs.autoWaiverRunArtifactBindings?.[entry.runId],
          entry.createdAt,
        ),
    );

  // kurone-kito/idd-skill#4015: the approval that replaces the auto-waiver
  // for a decision-rule diff. Only the latest review per login counts (a
  // later `CHANGES_REQUESTED` review, or dismissing the approval, withdraws
  // it; a dismissal does not rerun the check, so it takes effect only on
  // the next run), it must be bound to the current HEAD, and its author must be in
  // the configured `trustedMarkerActors` list. Not a Copilot substitute for
  // any other pull request. Deliberately gated like the maintainer-
  // authorized waiver (`!scopeNotApplicable` only), not like
  // `autoWaiverValid`: the claim guards there exist because no human
  // judges the auto-waiver, while this path is a trusted human's judgment.
  const decisionRuleApprovalValid =
    !scopeNotApplicable &&
    decisionRuleFilesTouched &&
    hasTrustedHeadApproval(
      reviews,
      prHeadSha,
      options.decisionRuleApproverLogins ?? [],
    );
  if (
    !scopeNotApplicable &&
    !converged &&
    decisionRuleFilesTouched &&
    !decisionRuleApprovalValid
  ) {
    reasons.push(
      `this pull request changes the gate's own decision rules (${touchedDecisionRuleFiles.join(', ')}), so the self-referential-bootstrap-auto waiver does not apply: it needs a converged review, an approving review on the current HEAD from a login in trustedMarkerActors, or a maintainer-authorized waiver after the deadline or while Copilot is terminally unavailable`,
    );
  }

  const waiver: AdvisoryConvergenceWaiver = {
    mode: waiverMode,
    checkSelector: waiverCheckSelector,
    activeClaimId,
    validCount: validWaiverCount,
    outageRelieved: outageRelief.relieved,
    autoWaiverValid,
    decisionRuleFilesTouched,
    decisionRuleApprovalValid,
  };
  const waived =
    !scopeNotApplicable && (validWaiverCount > 0 || outageRelief.relieved);
  if (!scopeNotApplicable && !converged && terminalUnavailable && !waived) {
    reasons.push(
      waiverMode === 'maintainer-authorized'
        ? `Copilot is terminally unavailable (recovery cap exhausted and terminal window elapsed with no current-HEAD review) with no valid maintainer external-check waiver and no active provider-outage declaration relief for selector "${waiverCheckSelector}" on current HEAD`
        : `Copilot is terminally unavailable (recovery cap exhausted and terminal window elapsed with no current-HEAD review) and no waiver is available (ciGate.externalCheckWaivers.mode is "${waiverMode}", not "maintainer-authorized")`,
    );
  } else if (!scopeNotApplicable && !converged && deadlinePassed && !waived) {
    reasons.push(
      waiverMode === 'maintainer-authorized'
        ? `deadline (${deadlineMinutes}m) passed with no valid maintainer external-check waiver for selector "${waiverCheckSelector}" on current HEAD (a provider-outage declaration cannot relieve the deadline-only path -- it requires this pull request's own proven terminal-unavailable state)`
        : `deadline (${deadlineMinutes}m) passed and no waiver is available (ciGate.externalCheckWaivers.mode is "${waiverMode}", not "maintainer-authorized")`,
    );
  }

  const ready =
    scopeNotApplicable ||
    converged ||
    ((deadlinePassed || terminalUnavailable) && waived) ||
    autoWaiverValid ||
    decisionRuleApprovalValid;

  // kurone-kito/idd-skill#2657 (Copilot review, PR #2895): the
  // `reasons.push` guards above only exclude `waived`, so a `ready`
  // verdict reached solely through `autoWaiverValid` (never gated
  // behind `deadlinePassed`/`terminalUnavailable` the way `waived` is)
  // could otherwise carry a stale "deadline passed with no valid
  // waiver" or "terminally unavailable" explanation alongside
  // `ready: true` -- a directly contradictory pair no consumer of this
  // JSON verdict should ever see. Mirrors the existing `nextActions`
  // invariant below: a ready verdict's `reasons` is always `[]`.
  if (ready) {
    reasons.length = 0;
  }

  const reviewReport: AdvisoryConvergenceReviewReport = {
    ...review,
    satisfied: reviewSatisfied,
    suppressedCitation: {
      citedCount: citation.citedCount,
      citationFreeCount: citation.citationFreeCount,
      citedDispositionsSatisfied,
      reviewAckValid: hasValidReviewAck,
    },
  };
  // #2143: same catalog as the stderr track. Computed AFTER `ready` so a
  // ready verdict is always `[]`; `ready` itself never reads this field.
  const nextActions = collectAssertNextActions(
    {
      ready,
      prNumber: inputs.prNumber,
      prHeadSha,
      primaryBotLogin,
      applicability,
      review: reviewReport,
      threads: threadClause,
      deadline,
      waiver,
      sameHeadReroll,
      terminal,
      lowRiskTier: inputs.lowRiskTier,
    },
    { triageRecord: options.triageRecord },
  );

  return {
    protocolVersion: '1',
    decisionAuthority: 'instructions',
    prNumber: inputs.prNumber,
    prHeadSha,
    now,
    primaryBotLogin,
    applicability,
    // #2050: `satisfied` reported here is the disposition-aware override
    // (`reviewSatisfied`), not the raw mechanical value
    // `resolveLatestCopilotReviewClause` itself returns -- every other field
    // (`matchesHead` / `itemCount` / `suppressedCount` / `submittedAt` /
    // `found` / `commitId`) is untouched.
    review: reviewReport,
    threads: threadClause,
    pending,
    // #5507: present only when the collector read it, so a verdict built
    // without it keeps exactly the shape it had before this field existed.
    ...(inputs.lowRiskTier !== undefined
      ? { lowRiskTier: inputs.lowRiskTier }
      : {}),
    deadline,
    waiver,
    dispositionEvidence: dispositionEvidenceReport,
    sameHeadReroll,
    terminal,
    converged,
    waived,
    ready,
    reasons,
    nextActions,
  };
}

// `isVerifiedCopilotAuthor` (#1686 defense-in-depth on top of
// `isCopilotReviewerLogin`'s login-string check) and
// `resolveLatestCopilotReviewClause` (Clause 1 evaluation against the
// single, absolute-latest Copilot review) now live in `review-clause.mts`
// and are imported above -- both used here unchanged, with
// `isVerifiedCopilotAuthor` also reused directly by
// `classifyCopilotAuthoredThreadIds` below.

/** Thread IDs whose *originating* (first) comment is Copilot-authored.
 * `summarizeReviewThreadsForGate` classifies by latest-commenter identity
 * for a different purpose (backlog gating) and is not bot-scoped, so this
 * is new, narrow logic -- the disposition-marker validity it feeds into
 * still comes entirely from the reused `summarizeDispositionEvidenceForGate`
 * output. */
export function classifyCopilotAuthoredThreadIds(
  threads: ReviewThreadPayload[],
  primaryBotLogin: string,
): Set<string> {
  const ids = new Set<string>();
  threads.forEach((thread, index) => {
    // GitHub's GraphQL `comments` connection on a review thread returns
    // comments in creation order -- the same assumption `fetchReviewThreads`
    // / `fetchThreadCommentPages` already rely on when appending paginated
    // results without re-sorting -- so the thread-opening comment is always
    // `nodes[0]`. Deliberately not timestamp-sorted: `compareIsoTimestamps`
    // sorts a missing/invalid `createdAt` BEFORE any valid one (by design,
    // for existing "pick the latest, ignore garbage" call sites elsewhere),
    // which would let a later reply with a bad timestamp silently usurp
    // "originating" status and make a genuinely Copilot-opened thread
    // invisible to this gate.
    const originating = (thread.comments?.nodes ?? [])[0];
    if (
      originating &&
      isVerifiedCopilotAuthor(originating.author, primaryBotLogin)
    ) {
      // Match `summarizeDispositionEvidenceForGate`'s own
      // `missingThreads[].id` fallback exactly (protocol-helpers.mts) so a
      // thread with an empty/missing GraphQL id still round-trips through
      // the `.has()` lookup in the caller instead of silently diverging.
      ids.add(String(thread.id ?? '') || `thread-${index + 1}`);
    }
  });
  return ids;
}

/**
 * #2050: Copilot-authored thread IDs whose *originating* comment belongs to
 * a SPECIFIC review (matched by GraphQL review node id), unlike
 * {@link classifyCopilotAuthoredThreadIds}'s review-agnostic set (every
 * Copilot-authored thread anywhere in the PR's history -- which Clause 2
 * genuinely needs). Clause 1's `itemCount`-half needs narrower, review-bound
 * evidence: `threadClause.satisfied` alone can be vacuously true from an
 * OLDER, already-dispositioned review's threads while the LATEST review's
 * own items have no thread representation at all -- a resolved-but-stale
 * thread must never stand in for the CURRENT review's own coverage (Copilot
 * review, this PR). Each thread's originating comment's `pullRequestReview`
 * is already fetched by `fetchReviewThreads` below; matching on its `id`
 * against a Copilot review's own `id` (review-clause.mts's `reviewId`) also
 * proves Copilot authorship by construction (every comment in one GitHub
 * review shares that review's single author), but `isVerifiedCopilotAuthor`
 * is still checked directly for defense-in-depth, matching this file's
 * existing convention. `reviewId === ''` (not found / off-HEAD) always
 * returns an empty set, fail-closed.
 */
export function classifyThreadIdsForReview(
  threads: ReviewThreadPayload[],
  primaryBotLogin: string,
  reviewId: string,
): Set<string> {
  const ids = new Set<string>();
  if (!reviewId) return ids;
  threads.forEach((thread, index) => {
    const originating = (thread.comments?.nodes ?? [])[0];
    if (
      originating &&
      isVerifiedCopilotAuthor(originating.author, primaryBotLogin) &&
      String(originating.pullRequestReview?.id ?? '') === reviewId
    ) {
      ids.add(String(thread.id ?? '') || `thread-${index + 1}`);
    }
  });
  return ids;
}

/**
 * Same-HEAD advisory reroll marker evidence (#1511): count and latest
 * GitHub `created_at` of trusted `advisory-reroll:` comments whose embedded
 * HEAD SHA matches the current HEAD. Mirrors `summarizeAdvisoryWaitMarkers`
 * (protocol-helpers.mts)'s same-head-scoped half, but kept local to this
 * file rather than added there -- matching the `classifyCopilotAuthored-
 * ThreadIds` precedent above (new, gate-specific logic that no other
 * helper needs). Deliberately does NOT feed `advisory-wait:`'s unscoped
 * REQUEST_CAP counting: separateness from that cap is a named #1511
 * acceptance criterion, achieved simply by using a distinct marker prefix
 * that `summarizeAdvisoryWaitMarkers`'s own regexes never match.
 */
function summarizeSameHeadRerollMarkers(
  comments: IssueCommentPayload[],
  prHeadSha: string,
  trustedMarkerLogins: string[],
): { count: number; latestAt: string } {
  const trusted = new Set(trustedMarkerLogins);
  // prHeadSha is already validated to `^[0-9a-f]{40}$` by the caller (see
  // the top of computeAdvisoryConvergenceVerdict), so it is safe to embed
  // directly in a RegExp literal with no escaping -- a hex string has no
  // regex-special characters. Requires the FULL canonical marker shape --
  // a valid trailing ISO-8601 timestamp, end-anchored -- matching the
  // `advisory-reroll:` entry in `OPERATIONAL_MARKERS` (marker-helpers.mts)
  // exactly, not merely a loose prefix+SHA check: an accidental or
  // malformed trusted comment (a typo'd timestamp, or appended prose after
  // the SHA) must never consume one of the bounded reroll attempts, since
  // that budget is small (default 2) and a false increment costs much more
  // proportionally than it would against the much larger REQUEST_CAP
  // (PR #1517 review).
  const pattern = new RegExp(
    `^advisory-reroll:\\s+\\S+\\s+${prHeadSha}\\s+\\d{4}-\\d{2}-\\d{2}T\\d{2}:\\d{2}:\\d{2}(?:\\.\\d+)?Z\\s*$`,
  );
  let count = 0;
  let latestAt = '';
  for (const comment of comments) {
    const body = String(comment.body ?? '').trimEnd();
    if (!pattern.test(body)) continue;
    const login = String(comment.author?.login ?? comment.user?.login ?? '')
      .trim()
      .toLowerCase();
    if (!trusted.has(login)) continue;
    count += 1;
    // GitHub server `createdAt`/`created_at` ONLY -- never an embedded,
    // agent-supplied timestamp. Same "clock anchor is marker created_at,
    // not embedded text" invariant AW2 already states for advisory-wait:,
    // load-bearing here since `inFlight` compares this against
    // `review.submittedAt`, another GitHub server timestamp.
    const createdAt = String(comment.createdAt ?? comment.created_at ?? '');
    if (
      isValidIsoTimestamp(createdAt) &&
      (!latestAt || Date.parse(createdAt) > Date.parse(latestAt))
    ) {
      latestAt = createdAt;
    }
  }
  return { count, latestAt };
}

// kurone-kito/idd-skill#3259: the `review-ack:` marker validity check
// (previously `REVIEW_ACK_MARKER_PATTERN` + this function's own body, #2050
// / #2056) now lives in `protocol-helpers.mts` as the exported
// `hasTrustedReviewAckAfter`, so a second caller
// (`merged-pr-feedback-sweep.mts`) can reuse the exact same check instead of
// a second ad-hoc implementation. This thin wrapper keeps the existing call
// site below and this file's `prHeadSha`-shaped parameter name unchanged --
// Clause 1 behavior is unaffected by the move.
function resolveHasValidReviewAck(
  comments: IssueCommentPayload[],
  trustedMarkerLogins: string[],
  reviewSubmittedAt: string,
  prHeadSha: string,
): boolean {
  return hasTrustedReviewAckAfter(
    comments,
    trustedMarkerLogins,
    reviewSubmittedAt,
    prHeadSha,
  );
}

/** Whole minutes elapsed from `start` to `end`, clamped to 0 and floored --
 * matching `minutesBetweenIso` (protocol-helpers.mts) exactly, so a clock-
 * skew or malformed-timestamp edge case can never make `deadline.elapsed-
 * Minutes` negative or fractional. Not reused directly since that helper is
 * not exported. */
function minutesBetween(start: string, end: string): number {
  const startMs = Date.parse(start);
  const endMs = Date.parse(end);
  if (!Number.isFinite(startMs) || !Number.isFinite(endMs) || endMs < startMs) {
    return 0;
  }
  return Math.floor((endMs - startMs) / 60000);
}

/** Parsed CLI arguments. */
interface AdvisoryConvergenceArgs {
  prNumber: number | null;
  owner: string;
  repo: string;
  claimIssueNumber: number | null;
  trustedMarkerLogins: string;
  advisoryBotLogins: string;
  now: string;
  assert: boolean;
  help: boolean;
}

// Flag-spec keys stay the dashed literal on purpose (never bare keys like
// `pr:`): tests/flag-name-matrix.test.mts scans this file's *compiled*
// .mjs source text for quoted flag literals such as the --pr spec key
// below. See cli-args.mts's module header for the full invariant. (This
// comment deliberately avoids writing that key inside matching quote
// marks, so it cannot itself satisfy the scan if the real key is ever
// renamed -- see #1446's PR description for why that matters.)
const ADVISORY_CONVERGENCE_FLAG_SPEC = {
  '--pr': { type: 'string' },
  '--owner': { type: 'string', default: '' },
  '--repo': { type: 'string', default: '' },
  '--claim-issue': { type: 'string' },
  '--trusted-marker-logins': { type: 'string', default: '' },
  '--advisory-bot-logins': { type: 'string', default: '' },
  '--now': { type: 'string', default: '' },
  '--assert': { type: 'boolean', default: false },
  '--help': { type: 'boolean', short: 'h' },
} as const;

export function parseArgs(argv: string[]): AdvisoryConvergenceArgs {
  const { values, help } = parseCliArgs(argv, ADVISORY_CONVERGENCE_FLAG_SPEC);
  return {
    // Both resolve-to-null on an invalid/absent value (fails closed at the
    // caller) -- the established contract this migration must preserve;
    // see "an invalid --pr resolves to null" in tests/advisory-convergence.
    // test.mts.
    prNumber: parseCanonicalIntegerOrNull(values.pr as string | undefined),
    owner: values.owner as string,
    repo: values.repo as string,
    claimIssueNumber: parseCanonicalIntegerOrNull(
      values['claim-issue'] as string | undefined,
    ),
    trustedMarkerLogins: values['trusted-marker-logins'] as string,
    advisoryBotLogins: values['advisory-bot-logins'] as string,
    now: values.now as string,
    assert: values.assert as boolean,
    help,
  };
}

function printHelp(): void {
  process.stdout.write(`Usage:
  node scripts/advisory-convergence.mjs --pr <number> [--owner <owner>] [--repo <repo>] [--claim-issue <number>] [--trusted-marker-logins <login1,login2>] [--advisory-bot-logins <login1,login2>] [--now <ISO8601>] [--assert] [--help]

Read-only: asserts whether the primary advisory bot's review has converged
on the current PR HEAD. Every invocation other than --help/-h prints the
JSON verdict to stdout. Without --assert, always exits 0 (report-only).
With --assert, exits non-zero unless the verdict is "ready" (converged, or
validly waived past the configured deadline).
`);
}

/** Cheap pending-review watch. It never means the gate is ready. */
export interface PendingReviewWatchResult {
  kind: 'unchanged' | 'changed' | 'unknown';
  fingerprint: string | null;
  /**
   * Reviews this watch actually read. The poll compares them with the
   * verdict's own review set before it will skip a later collection.
   * Test doubles may omit the field and keep the fingerprint contract.
   */
  reviews?: readonly unknown[];
}

/** Dependencies injected by tests; production defaults perform real I/O. */
export interface AdvisoryConvergenceDeps {
  collect: (args: AdvisoryConvergenceArgs) => {
    inputs: AdvisoryConvergenceInputs;
    options: AdvisoryConvergenceOptions;
  };
  /**
   * Optional HEAD and review-identity watch. When omitted, every in-budget
   * poll tick still runs a full collection. Production supplies one.
   */
  watchPendingReview?: (
    argv: string[],
    previousFingerprint: string | null,
  ) => PendingReviewWatchResult;
  /**
   * #3944: whether a Copilot `review_requested` event is recorded after the
   * current head commit. Consulted only for a stale-head verdict whose sole
   * reason is that the primary bot's latest review targets an older commit.
   * Omitted, or `false`, keeps the immediate failure.
   */
  copilotReviewRequestCoversHead?: (
    argv: string[],
    prHeadSha: string,
    primaryBotLogin: string,
  ) => boolean;
}

const defaultDeps: AdvisoryConvergenceDeps = {
  collect: collectFromGitHub,
};

/**
 * Parse argv, collect evidence (via `deps.collect`, real `gh` calls by
 * default), compute the verdict, and derive the `--assert` exit code.
 * Mirrors `idd-merge-execute.mts`'s `runMergeExecute` DI pattern so tests
 * can substitute a fake `collect` instead of shelling out to `gh`.
 */
export function runAdvisoryConvergence(
  argv: string[],
  deps: AdvisoryConvergenceDeps = defaultDeps,
): {
  verdict: AdvisoryConvergenceVerdict | null;
  exitCode: number;
  help: boolean;
  /** The normalized mode stays beside, not inside, the public verdict so
   * CLI stderr can render the same pointers without widening its schema. */
  triageRecord?: AdvisoryConvergenceOptions['triageRecord'];
  /** #3541: a one-line usage error naming `--now` and its accepted shapes,
   * set instead of throwing when `--now` was given a value
   * {@link normalizeNowFlag} rejects -- so the CLI entry point below can
   * print it cleanly and exit non-zero without an uncaught stack trace,
   * the same way `help` short-circuits before any collection happens.
   * `undefined` (never set) on every other path, mirroring
   * `idd-merge-execute.mts`'s `runMergeExecute` return shape. */
  nowFlagError?: string;
} {
  const args = parseArgs(argv);
  if (args.help) {
    return { verdict: null, exitCode: 0, help: true };
  }
  if (!args.prNumber) {
    throw markCliUsageError(
      new Error('missing required --pr <number> argument'),
    );
  }
  // #3541: normalize BEFORE any collection or pure verdict computation --
  // `computeAdvisoryConvergenceVerdict`'s own `isValidIsoTimestamp` gate
  // stays unchanged and must never see a malformed value, and an
  // otherwise-valid numeric-offset value must reach it already converted
  // to the canonical UTC shape that gate accepts.
  if (args.now) {
    const normalizedNow = normalizeNowFlag(args.now);
    if (normalizedNow === null) {
      return {
        verdict: null,
        exitCode: 1,
        help: false,
        nowFlagError: NOW_FLAG_USAGE_MESSAGE,
      };
    }
    args.now = normalizedNow;
  }

  const { inputs, options } = deps.collect(args);
  const triageRecord = options.triageRecord ?? 'off';
  const verdict = computeAdvisoryConvergenceVerdict(inputs, {
    ...options,
    triageRecord,
  });
  const exitCode = args.assert ? (verdict.ready ? 0 : 1) : 0;
  return { verdict, exitCode, help: false, triageRecord };
}

/**
 * #2015: `true` only for the narrow "primary bot has not reviewed this
 * pull request AT ALL yet" verdict shape -- the one case
 * {@link runAdvisoryConvergenceWithPoll} is allowed to poll on. Deliberately
 * NOT true for "the bot's latest review targets an older commit" (a
 * *different* `reasons[]` string, produced once `review.found` is `true`
 * but `matchesHead` is `false` -- see the `pending`/`reasons.push` pair in
 * {@link computeAdvisoryConvergenceVerdict}): once the bot has reviewed the
 * PR at least once, `review.found` stays `true` forever, so this predicate
 * can only ever fire before the bot's very first review lands. That is
 * exactly the issue #2015 acceptance criterion ("the only reason a first
 * check would fail is '{bot} has not reviewed this pull request yet' --
 * not on any other failure reason"), not an accidental scope gap: a later
 * push invalidating an earlier review is a different race with a different
 * reason string. #3944 reverses that for one case only: a stale head whose
 * re-review was requested after the head commit now polls, through
 * {@link isSoleStaleHeadCopilotReviewReason}. Any other stale-head shape still
 * fails at once, as does a push whose re-review was never requested.
 *
 * `reasons.length === 1` is defense-in-depth, not redundant with the
 * `pending`/`review.found` pair: an unusually short configured deadline
 * (or a terminal-Copilot-unavailability state) can append its own reason
 * alongside the pending one, and this predicate must not poll then either
 * -- polling cannot help a deadline/terminal reason converge.
 */
export function isSoleCopilotNotReviewedYetReason(
  verdict: AdvisoryConvergenceVerdict,
): boolean {
  return (
    verdict.pending &&
    !verdict.review.found &&
    verdict.reasons.length === 1 &&
    verdict.reasons[0] ===
      `${verdict.primaryBotLogin} has not reviewed this pull request yet`
  );
}

/**
 * #3944: `true` only for a stale-head verdict whose sole reason is that the
 * primary bot's latest review targets an older commit than the current HEAD.
 * On its own this does not justify a poll: {@link runAdvisoryConvergenceWithPoll}
 * also needs a Copilot `review_requested` event recorded after the head commit,
 * so a head nobody asked Copilot to review still fails at once.
 */
export function isSoleStaleHeadCopilotReviewReason(
  verdict: AdvisoryConvergenceVerdict,
): boolean {
  return (
    verdict.pending &&
    verdict.review.found &&
    !verdict.review.matchesHead &&
    verdict.reasons.length === 1 &&
    verdict.reasons[0] ===
      `latest ${verdict.primaryBotLogin} review (commit ${verdict.review.commitId || '<unknown>'}) does not cover current HEAD ${verdict.prHeadSha}`
  );
}

/** Poll interval for {@link runAdvisoryConvergenceWithPoll}'s bounded wait
 * (#2015), within the issue's suggested 5-10s cadence. */
export const DEFAULT_COPILOT_REVIEW_POLL_INTERVAL_MS = 7_500;

/** Total bounded wait budget, across all poll attempts, for
 * {@link runAdvisoryConvergenceWithPoll}. #2015 set ~60 s, which is too short
 * for a re-review of a new head: #3944 measured 3 to 7 minutes from the
 * request to Copilot's review, so the ceiling is 10 minutes. The job's
 * `timeout-minutes` is raised to match, and stays under the runner's limit. */
export const DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS = 600_000;

const POLICY_SCHEMA = loadJson('schemas/policy.schema.json');

/**
 * Resolve the configured Copilot-review bounded-poll interval/ceiling
 * (#2333) from `.github/idd/config.json`'s `advisoryConvergence` section,
 * scoped-validated the same way every policy reader in this file's
 * `advisory-wait-policy.mts` siblings validates its own subtree (#1359): an
 * unrelated invalid field elsewhere in the document must not zero out an
 * otherwise-valid `advisoryConvergence` section. Missing config, an
 * unreadable/malformed file, or a schema-invalid `advisoryConvergence`
 * section all fail closed to today's hardcoded defaults -- reproducing the
 * pre-#2333 behavior exactly, per that issue's own acceptance criterion.
 *
 * Deliberately a separate config subtree from `advisoryWait.pollInterval`
 * (`advisory-wait-policy.mts`, a whole-minute-only ISO 8601 duration): that
 * key governs the E-phase advisory-wait protocol's own longer-horizon wait
 * loop. This poll is shorter-lived and runs entirely inside the
 * `idd-advisory-convergence` required check itself, before the E-phase
 * protocol ever engages, so it needs sub-minute precision the whole-minute
 * pattern cannot express -- reusing that key's name or pattern here would
 * misrepresent this as the same setting.
 */
export function readCopilotReviewPollPolicy(
  path: string = '.github/idd/config.json',
): { pollIntervalMs: number; maxWaitMs: number } {
  const fallback = {
    pollIntervalMs: DEFAULT_COPILOT_REVIEW_POLL_INTERVAL_MS,
    maxWaitMs: DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
  };
  try {
    const config = JSON.parse(readFileSync(path, 'utf8'));
    if (
      validateConfigSection(config, POLICY_SCHEMA, 'advisoryConvergence')
        .length > 0
    ) {
      return fallback;
    }
    const section = ((config as { advisoryConvergence?: unknown } | null)
      ?.advisoryConvergence ?? {}) as {
      copilotReviewPollInterval?: unknown;
      copilotReviewPollMaxWait?: unknown;
    };
    return {
      pollIntervalMs:
        parseIsoDurationToMs(section.copilotReviewPollInterval) ??
        fallback.pollIntervalMs,
      maxWaitMs:
        parseIsoDurationToMs(section.copilotReviewPollMaxWait) ??
        fallback.maxWaitMs,
    };
  } catch {
    return fallback;
  }
}

/** Options accepted by {@link runAdvisoryConvergenceWithPoll}. All optional
 * -- `sleep` and `now` exist solely so tests can inject a deterministic,
 * instant fake clock instead of a real bounded wait; production always uses
 * the real `sleepSync`/`Date.now` pair. Both must be supplied together for a
 * fake clock to behave correctly (`sleep`'s fake advances must be the ONLY
 * thing `now` reads) -- a test that fakes one but not the other either
 * hangs (real `now`, faked instant `sleep`: the deadline never approaches
 * except via genuine wall-clock time) or spins (faked `now`, real `sleep`:
 * unlikely, but keep the pair together regardless). */
export interface AdvisoryConvergencePollOptions {
  pollIntervalMs?: number;
  maxWaitMs?: number;
  sleep?: (ms: number) => void;
  /** Defaults to `Date.now` (not `performance.now`) -- matching the exact
   * clock source `rerun-advisory-convergence.mts`'s own `waitForNewAttempt`
   * deadline already uses for the identical bounded-poll shape. */
  now?: () => number;
}

/** Falls back to `fallback` for a non-finite or non-positive value --
 * mirrors `gh-exec.mts`'s `withBoundedRetry` guard on its own duration
 * options, so a `NaN`/zero/negative caller-supplied interval or budget
 * cannot silently defeat the bound (a zero interval against a real,
 * non-faked clock would otherwise tight-loop until `maxWaitMs` elapses). */
function positiveMsOrDefault(
  value: number | undefined,
  fallback: number,
): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? value
    : fallback;
}

/** Synchronous bounded sleep via `Atomics.wait` on a throwaway
 * `SharedArrayBuffer` -- the same technique
 * `rerun-advisory-convergence.mts`'s own `sleepSync` uses, chosen there (and
 * reused here rather than switching this file to `async`/`await`) so this
 * file can stay fully synchronous like every other helper in this module
 * family; duplicated as this one-line function rather than imported from
 * that sibling file, mirroring that file's own precedent of duplicating a
 * few lines over adding cross-file coupling for a narrow, already-stable
 * reuse. */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/** Stable identity for one cheap pending-review watch. */
export function pendingReviewFingerprint(input: {
  headSha: string;
  reviews: readonly unknown[];
}): string {
  const reviews = input.reviews.map((review) => {
    const row = (review ?? {}) as Record<string, unknown>;
    const user = row.user as { login?: unknown } | undefined;
    return {
      id: String(row.id ?? ''),
      user: String(user?.login ?? ''),
      state: String(row.state ?? ''),
      commitId: String(row.commit_id ?? row.commitId ?? ''),
      submittedAt: String(row.submitted_at ?? row.submittedAt ?? ''),
      body: String(row.body ?? ''),
    };
  });
  reviews.sort(
    (left, right) =>
      left.id.localeCompare(right.id) ||
      left.submittedAt.localeCompare(right.submittedAt),
  );
  return JSON.stringify({
    headSha: input.headSha.trim().toLowerCase(),
    reviews,
  });
}

export function classifyPendingReviewWatch(
  previousFingerprint: string | null,
  nextFingerprint: string | null,
): PendingReviewWatchResult['kind'] {
  if (nextFingerprint === null) return 'unknown';
  if (previousFingerprint === null) return 'unchanged';
  return previousFingerprint === nextFingerprint ? 'unchanged' : 'changed';
}

/**
 * Identity shared by a GraphQL verdict row and a REST watch row. Those
 * two GitHub APIs do not use the same review id, so a baseline check
 * compares author, submission time, commit, and body.
 */
function reviewIdentityKeys(reviews: readonly unknown[]): string[] {
  return reviews
    .map((review) => {
      const row = (review ?? {}) as Record<string, unknown>;
      const user = row.user as { login?: unknown } | undefined;
      const author = row.author as { login?: unknown } | undefined;
      const login = advisoryBotIdentityToken(user?.login ?? author?.login);
      const submittedRaw = String(
        row.submitted_at ?? row.submittedAt ?? '',
      ).trim();
      const submittedMs = Date.parse(submittedRaw);
      const submittedAt = Number.isNaN(submittedMs)
        ? submittedRaw
        : String(submittedMs);
      const commitId = String(row.commit_id ?? row.commitId ?? '')
        .trim()
        .toLowerCase();
      const body = row.body == null ? '' : String(row.body);
      return JSON.stringify({ login, submittedAt, commitId, body });
    })
    .sort();
}

function sameReviewIdentity(
  left: readonly unknown[],
  right: readonly unknown[],
): boolean {
  const leftKeys = reviewIdentityKeys(left);
  const rightKeys = reviewIdentityKeys(right);
  return (
    leftKeys.length === rightKeys.length &&
    leftKeys.every((value, index) => value === rightKeys[index])
  );
}

/** True when a parsed watch fingerprint names a different HEAD than the
 * verdict. Opaque tokens such as the poll tests' `baseline` have no JSON
 * `headSha` and stay on the fingerprint-only contract. A watched head
 * paired with an empty verdict head fails closed.
 */
function watchedFingerprintHeadDiffers(
  fingerprint: string,
  inputs: AdvisoryConvergenceInputs | null,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fingerprint);
  } catch {
    return false;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return false;
  }
  const headSha = (parsed as { headSha?: unknown }).headSha;
  if (typeof headSha !== 'string') return false;
  const watched = headSha.trim().toLowerCase();
  const verdict = (inputs?.prHeadSha ?? '').trim().toLowerCase();
  if (watched.length > 0 && verdict.length === 0) return true;
  return watched !== verdict;
}

/** True when the watch reported reviews that are not the verdict's set.
 * An omitted `reviews` array keeps the fingerprint-only test contract.
 */
function baselineReviewSetDiffers(
  baseline: PendingReviewWatchResult,
  inputs: AdvisoryConvergenceInputs | null,
): boolean {
  if (!Array.isArray(baseline.reviews)) return false;
  if (!inputs || !Array.isArray(inputs.reviews)) return true;
  return !sameReviewIdentity(inputs.reviews, baseline.reviews);
}

function readPendingReviewWatch(
  watch: NonNullable<AdvisoryConvergenceDeps['watchPendingReview']>,
  argv: string[],
  previousFingerprint: string | null,
): PendingReviewWatchResult {
  try {
    return watch(argv, previousFingerprint);
  } catch {
    return { kind: 'unknown', fingerprint: null };
  }
}

/**
 * Builds a pending-review watch: one HEAD read plus one review list per call.
 * A throw or a blank HEAD is unknown, never an empty successful watch.
 *
 * When argv carries no `--owner` or `--repo`, the repository is resolved from
 * the current checkout (one `gh repo view` read) once and reused by every
 * later call of the same instance, so a poll pays for it once instead of on
 * every tick (#3617). Only a resolved pair whose owner and repo are both
 * non-empty is kept: a throw or a blank value is unknown evidence, is never
 * cached, and the next call retries. The instance is therefore stateful; the
 * exported default keeps its cache for the life of the process, which is
 * exactly one poll for the CLI.
 */
export function createPendingReviewWatch(
  resolveRepository: () => {
    owner: string;
    repo: string;
  } = resolveCurrentGithubRepository,
): NonNullable<AdvisoryConvergenceDeps['watchPendingReview']> {
  let resolved: { owner: string; repo: string } | null = null;
  return (argv, previousFingerprint) => {
    try {
      const args = parseArgs(argv);
      if (!args.prNumber) return { kind: 'unknown', fingerprint: null };
      let currentRepo = resolved;
      if (!(args.owner && args.repo) && currentRepo === null) {
        currentRepo = resolveRepository();
        if (currentRepo.owner && currentRepo.repo) resolved = currentRepo;
      }
      const owner = args.owner || currentRepo?.owner || '';
      const repo = args.repo || currentRepo?.repo || '';
      if (!owner || !repo) return { kind: 'unknown', fingerprint: null };
      const port = createGithubProviderAdapter(owner, repo);
      const headSha = port
        .getChangeRequestHeadShaAndAuthor(Number(args.prNumber))
        .headSha.trim();
      if (!headSha) return { kind: 'unknown', fingerprint: null };
      const reviews = port.listReviews(Number(args.prNumber));
      const fingerprint = pendingReviewFingerprint({ headSha, reviews });
      return {
        kind: classifyPendingReviewWatch(previousFingerprint, fingerprint),
        fingerprint,
        reviews,
      };
    } catch {
      return { kind: 'unknown', fingerprint: null };
    }
  };
}

export const watchPendingReviewFromGitHub = createPendingReviewWatch();

defaultDeps.watchPendingReview = watchPendingReviewFromGitHub;

/**
 * #3944: production answer to "has a Copilot re-review of this head been
 * requested after the head commit?", read from the PR timeline with the same
 * check the advisory-wait path uses. Fails closed: an unresolvable repository,
 * a failed read, or a missing head yields `false`, which keeps the immediate
 * stale-head failure.
 */
export function createCopilotRequestCoverage(
  resolveRepository: () => {
    owner: string;
    repo: string;
  } = resolveCurrentGithubRepository,
): NonNullable<AdvisoryConvergenceDeps['copilotReviewRequestCoversHead']> {
  let resolved: { owner: string; repo: string } | null = null;
  return (argv, prHeadSha, primaryBotLogin) => {
    try {
      const args = parseArgs(argv);
      if (!args.prNumber || !prHeadSha) return false;
      let currentRepo = resolved;
      if (!(args.owner && args.repo) && currentRepo === null) {
        currentRepo = resolveRepository();
        if (currentRepo.owner && currentRepo.repo) resolved = currentRepo;
      }
      const owner = args.owner || currentRepo?.owner || '';
      const repo = args.repo || currentRepo?.repo || '';
      if (!owner || !repo) return false;
      const port = createGithubProviderAdapter(owner, repo);
      const timeline = port.getWorkItemTimeline(
        Number(args.prNumber),
      ) as Parameters<typeof computeCopilotPendingCoversHead>[0];
      return computeCopilotPendingCoversHead(
        timeline,
        prHeadSha,
        primaryBotLogin,
      );
    } catch {
      return false;
    }
  };
}

defaultDeps.copilotReviewRequestCoversHead = createCopilotRequestCoverage();

/**
 * #3944: the same poll also covers a stale head whose Copilot re-review was
 * requested after the head commit ({@link isSoleStaleHeadCopilotReviewReason}
 * plus `deps.copilotReviewRequestCoversHead`, read once per observed head and
 * only for that verdict shape). A stale head with no such request, or with any
 * other blocking reason, still fails on the first pass. A review that never
 * lands still fails at the ceiling.
 *
 * #2015: wraps {@link runAdvisoryConvergence} with a short, bounded poll
 * for the narrow case {@link isSoleCopilotNotReviewedYetReason} identifies
 * -- absorbing the common race where the `pull_request`/`pull_request_target`
 * `synchronize` trigger fires (and this CLI runs) before the primary
 * bot's own review has actually landed (typically 10-40s later). Every
 * other not-ready reason still fails on the very
 * first pass with no wait, exactly as {@link runAdvisoryConvergence} alone
 * already does -- this wrapper adds no new pass path, only absorbs a
 * latency this one specific reason is known to resolve on its own. Does
 * NOT change `--assert`'s exit-code contract or roadmap #1342's
 * deterministic, fail-closed convergence policy: if the bot's review still
 * has not landed by the end of the window, or lands with outstanding
 * items, the final result fails exactly as `runAdvisoryConvergence` alone
 * would have failed immediately.
 *
 * `exitCode !== 0` from the first attempt already implies `--assert` was
 * passed and the verdict was not ready (the only way
 * {@link runAdvisoryConvergence} returns non-zero), so this never needs to
 * re-parse `argv` itself to check `--assert`.
 *
 * The bound is wall-clock, not sleep-count: `maxWaitMs` is a deadline
 * (`now() + maxWaitMs`), and each iteration's actual sleep is capped to the
 * REMAINING budget, not the nominal `pollIntervalMs` (PR #2023 review,
 * Codex P2) -- production `collectFromGitHub` performs several real,
 * potentially slow `gh` calls per re-check, and counting only requested
 * sleep time (ignoring that collection time) could let the loop run well
 * past its documented bound and risk the hosting workflow's own
 * `timeout-minutes` before ever reaching its fail-closed exit.
 *
 * A re-check is never launched once a sleep has already consumed the full
 * remaining budget (PR #2023 review round 2, Codex P2 + Copilot) --
 * `collectFromGitHub` has its own independent `gh` timeouts (up to
 * `DEFAULT_GH_PAGINATED_TIMEOUT_MS` = 120s, #1675) that this poll's
 * `maxWaitMs` cannot bound from the outside, so starting a fresh collection
 * pass exactly AT the deadline could otherwise blow the wall-clock bound
 * wide open. KNOWN RESIDUAL: a collection that starts just BEFORE the
 * deadline (i.e. while genuine budget remains) can still run long, bounded
 * only by `gh-exec.mts`'s own per-call timeouts, not by `maxWaitMs` --
 * threading a remaining-budget deadline into every `gh` call inside
 * `collectFromGitHub` would close that gap but is a multi-call-site change
 * out of scope for this narrow poll wrapper. One consequence: a
 * `pollIntervalMs` configured `>=` `maxWaitMs` yields zero re-checks (the
 * first sleep alone exhausts the budget) -- an edge case only reachable via
 * an explicit non-default override, never the production defaults below.
 *
 * KNOWN RESIDUAL (PR #2023 review, Codex P1), reshaped by #2764 Phase 1:
 * the hosting workflow's concurrency group is keyed by PR number ALONE
 * across all three of its triggers, with `cancel-in-progress: true` (see
 * `idd-advisory-convergence.yml`'s own header). Originally, if the
 * primary bot's review landed WHILE this poll was still sleeping, that
 * submission started a fresh `pull_request_review`-triggered run
 * directly in the SAME concurrency group, cancelling this run before its
 * next scheduled re-check ever observed the review. `pull_request_review`
 * no longer triggers the hosting workflow directly (#2764 Phase 1 moved
 * it to a companion workflow); a review now reaches this run only
 * indirectly, via the companion's `gh run rerun` on an already-terminal
 * instance, not by entering this concurrency group as a fresh trigger
 * while a sibling is still polling. Whether a rerun re-entering this
 * group while another instance is still polling can still cancel it is
 * not re-derived here. No safe mechanical fix was found for the original
 * race within #2015's scope: narrowing the concurrency group would
 * defeat the deliberate cross-trigger debouncing the workflow's own
 * "Concurrency-hardening investigation"
 * comment already documents as load-bearing, and there is no way for a
 * script to detect an imminent cancellation from inside the run it is
 * about to lose. This is NOT a regression versus the pre-#2015 baseline,
 * only a narrower win than "no external rerun ever needed": before #2015,
 * this run always finished FAILURE well before the review landed (10-40s
 * later), so cancellation essentially never happened, but the resulting
 * rollup update from the later review-triggered run was ALREADY subject to
 * the exact same documented stale-rollup risk this residual describes (see
 * `#1381` in that same investigation comment) -- the pre-existing recovery
 * (`rerun-advisory-convergence.mjs`, which explicitly reruns a stale
 * CANCELLED-conclusion sibling instance, not only a FAILURE one) covers
 * this run's cancelled outcome exactly as it already covered the
 * pre-#2015 case. The poll's actual win is narrower than the eliminate-
 * every-rerun framing above: it resolves without any rerun specifically
 * when a scheduled re-check happens to observe the landed review before a
 * competing trigger's cancellation reaches this run -- which still occurs
 * whenever the review lands close to (but not exactly inside) an active
 * sleep, or after this poll's window has already closed.
 */
export function runAdvisoryConvergenceWithPoll(
  argv: string[],
  deps: AdvisoryConvergenceDeps = defaultDeps,
  pollOptions: AdvisoryConvergencePollOptions = {},
): {
  verdict: AdvisoryConvergenceVerdict | null;
  exitCode: number;
  help: boolean;
  triageRecord?: AdvisoryConvergenceOptions['triageRecord'];
  nowFlagError?: string;
} {
  let lastInputs: AdvisoryConvergenceInputs | null = null;
  const collectingDeps: AdvisoryConvergenceDeps = {
    ...deps,
    collect: (args) => {
      const collected = deps.collect(args);
      lastInputs = collected.inputs;
      return collected;
    },
  };
  let result = runAdvisoryConvergence(argv, collectingDeps);
  // #3944: the timeline is read once per head, and only for a stale-head
  // verdict. Any other not-ready shape never reaches the read.
  let requestCover: { head: string; covers: boolean } | null = null;
  const pollable = (verdict: AdvisoryConvergenceVerdict): boolean => {
    if (isSoleCopilotNotReviewedYetReason(verdict)) return true;
    if (!isSoleStaleHeadCopilotReviewReason(verdict)) return false;
    if (requestCover === null || requestCover.head !== verdict.prHeadSha) {
      requestCover = {
        head: verdict.prHeadSha,
        covers:
          deps.copilotReviewRequestCoversHead?.(
            argv,
            verdict.prHeadSha,
            verdict.primaryBotLogin,
          ) ?? false,
      };
    }
    return requestCover.covers;
  };
  if (result.exitCode !== 0 && result.verdict && pollable(result.verdict)) {
    const pollIntervalMs = positiveMsOrDefault(
      pollOptions.pollIntervalMs,
      DEFAULT_COPILOT_REVIEW_POLL_INTERVAL_MS,
    );
    const maxWaitMs = positiveMsOrDefault(
      pollOptions.maxWaitMs,
      DEFAULT_COPILOT_REVIEW_POLL_MAX_WAIT_MS,
    );
    const sleep = pollOptions.sleep ?? sleepSync;
    const now = pollOptions.now ?? Date.now;
    const deadline = now() + maxWaitMs;
    let fingerprint: string | null = null;
    let watchBaselineOk = false;
    const solePending = (): boolean =>
      result.exitCode !== 0 && !!result.verdict && pollable(result.verdict);
    // Re-anchor after every still-pending verdict. A watch that names a
    // different HEAD, or reviews the verdict missed, must not become the
    // unchanged baseline. Once the deadline has passed, do not start the
    // watch: a collection that began in budget can finish after it.
    const anchorBaseline = (): 'anchored' | 'differs' | 'unavailable' => {
      if (now() >= deadline || !deps.watchPendingReview) {
        watchBaselineOk = false;
        fingerprint = null;
        return 'unavailable';
      }
      const baseline = readPendingReviewWatch(
        deps.watchPendingReview,
        argv,
        null,
      );
      if (baseline.kind === 'unknown' || baseline.fingerprint === null) {
        watchBaselineOk = false;
        fingerprint = null;
        return 'unavailable';
      }
      if (
        watchedFingerprintHeadDiffers(baseline.fingerprint, lastInputs) ||
        baselineReviewSetDiffers(baseline, lastInputs)
      ) {
        watchBaselineOk = false;
        fingerprint = null;
        return 'differs';
      }
      fingerprint = baseline.fingerprint;
      watchBaselineOk = true;
      return 'anchored';
    };
    // One extra collection when the watch and the verdict disagree, then
    // one re-anchor. A second disagreement in the same pass does not
    // collect again.
    const recollectIfAnchorDiffers = (): void => {
      if (anchorBaseline() !== 'differs' || now() >= deadline) return;
      result = runAdvisoryConvergence(argv, collectingDeps);
      if (!solePending() || now() >= deadline) return;
      anchorBaseline();
    };
    recollectIfAnchorDiffers();
    while (now() < deadline && solePending()) {
      sleep(Math.min(pollIntervalMs, deadline - now()));
      // #2023 review round 2: don't launch a re-check once the sleep above
      // has already consumed the entire remaining budget -- see this
      // function's own doc comment for why (collection has its own
      // unbounded-relative-to-maxWaitMs `gh` timeouts).
      if (now() >= deadline) break;
      if (deps.watchPendingReview && watchBaselineOk) {
        const watched = readPendingReviewWatch(
          deps.watchPendingReview,
          argv,
          fingerprint,
        );
        // The watch itself is unbounded gh I/O. Once it has crossed the
        // deadline, do not start the full collection (#2023).
        if (now() >= deadline) break;
        const terminalRecheck = deadline - now() <= pollIntervalMs;
        if (watched.kind === 'unchanged' && !terminalRecheck) continue;
        if (watched.kind === 'unknown') watchBaselineOk = false;
      }
      result = runAdvisoryConvergence(argv, collectingDeps);
      if (!solePending()) break;
      recollectIfAnchorDiffers();
    }
  }
  return result;
}

// --- Production I/O: fetch PR/review/thread/comment evidence via `gh` ----

/**
 * `gh` stdio policy for the viewer-login probe (`gh api user`).
 *
 * Under GitHub Actions the workflow token is a GitHub App installation token
 * with no authenticated user, so `gh api user` always returns 403 ("Resource
 * not accessible by integration"). That is expected and harmless here:
 * `viewerLogin === ''` is the correct value in CI (there is no runner "self"
 * whose markers should be trusted). Only the inherited stderr leaks the
 * confusing 403 line into the run log, so under Actions we capture that
 * run's stderr (`stdio` pipe) to keep the log clean.
 *
 * Outside Actions (a local/interactive run) the probe normally succeeds; if it
 * genuinely fails we deliberately **inherit** stderr so the failure stays
 * visible — a silently-empty `viewerLogin` narrows self-marker trust, the same
 * fail-noisy concern #1396 hardens for the roadmap-audit helper.
 *
 * Both branches set `stdio` **explicitly** rather than leaning on
 * `execFileSync`'s default: that default already writes the child's stderr to
 * the parent (so a bare call would leak the 403), but relying on it is
 * non-obvious. `pipe` captures stderr (silent); `inherit` forwards it to the
 * parent (visible). stdin is `ignore` on both.
 *
 * #2267: this exact policy now lives inside
 * `ProviderPort.resolveViewerLoginSafeQuiet`'s GitHub adapter implementation
 * (`provider-adapter-github.mts`), which `collectFromGitHub` below calls
 * instead of invoking `gh` directly. Kept here, unused in production, only
 * because it is directly unit-tested pure logic (no `gh` invocation of its
 * own) documenting the policy the adapter mirrors.
 */
// audit:ignore-dead-export: no production caller found in this audit's first repo-wide run (#3478); left for follow-up triage rather than an unreviewed change to this file's own retry/backoff wiring
export function viewerProbeGhOptions(env: NodeJS.ProcessEnv = process.env): {
  stdio: StdioOptions;
} {
  return {
    stdio:
      env.GITHUB_ACTIONS === 'true'
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'pipe', 'inherit'],
  };
}

/** Total attempts (including the first) for {@link retryTransientGhFailure}. */
const RETRY_TRANSIENT_GH_FAILURE_ATTEMPTS = 3;
/** Base delay (ms) for {@link retryTransientGhFailure}'s backoff + jitter. */
const RETRY_TRANSIENT_GH_FAILURE_BASE_DELAY_MS = 200;

/**
 * True for `GhPaginatedResponseLimitError` (#3597), recognized by name for
 * the same reason `pre-merge-readiness` does: this file is migrated onto
 * `provider-port.mts` and may not import the gh-exec transport module.
 * That failure is deterministic -- the same response would exceed the same
 * ceiling on every attempt -- so retrying only repeats up to
 * `GH_API_PAGINATED_MAX_BYTES` of capture per attempt. The cause chain is
 * walked because a port adapter may wrap the failure.
 */
function isPaginatedResponseLimitError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && current instanceof Error; depth += 1) {
    if (current.name === 'GhPaginatedResponseLimitError') return true;
    current = current.cause;
  }
  return false;
}

/**
 * #2459: `collectFromGitHub`'s hot-path single-shot `gh` calls threw with
 * no retry on any failure, so a several-second runner network blip
 * crashed the whole required `idd-advisory-convergence` CI job instead of
 * self-healing, burning a full `ciWait.rerunPolicy` rerun-once budget
 * entry on pure infrastructure noise. Retry only a genuinely transient
 * failure: no parsed HTTP status (a transport-level blip with no server
 * response -- e.g. the truncated captured stdout `#1394` already
 * documents under heavy concurrent load) or a 5xx. A definitive 4xx
 * (not-found, forbidden, unauthorized, etc.) is a permanent rejection a
 * retry cannot fix, so it rethrows immediately instead of wasting the
 * attempt budget. A paginated response-limit failure (#3597) also has no
 * HTTP status but is just as deterministic, so it rethrows immediately
 * too (see `isPaginatedResponseLimitError`).
 *
 * Deliberately self-contained (reuses this file's own `sleepSync`, does
 * NOT import `gh-exec.mts`'s async `withBoundedRetry`): this file is
 * already migrated onto `provider-port.mts` (lint-source-boundaries'
 * PROVIDER-PORT-MIGRATED rule), which forbids regaining a direct
 * `gh-exec.mts` import; several of the wrapped port methods below
 * are also called, with no retry, by many other synchronous callers
 * across the codebase, so converting them (and this file's own synchronous call
 * chain) to `async` to use the Promise-based `withBoundedRetry` would
 * cascade well beyond this caller's scope.
 *
 * `deps.sleep` defaults to the real, blocking `sleepSync` (production
 * behavior); a test exercising a retry path injects a no-op to avoid a
 * real wall-clock delay per attempt (Copilot review, PR #2502).
 */
export function retryTransientGhFailure<T>(
  task: () => T,
  deps: { sleep?: (ms: number) => void } = {},
): T {
  const sleep = deps.sleep ?? sleepSync;
  for (let attempt = 1; ; attempt += 1) {
    try {
      return task();
    } catch (error) {
      const status = deriveGhHttpStatus(error);
      // A load-control refusal (#3586) has no status but is no transient
      // fault: it is the outcome of bounded waiting, and a retry only waits
      // again.
      const retryable =
        !isNotDispatchedRefusal(error) &&
        !isPaginatedResponseLimitError(error) &&
        (status === null || status >= 500);
      if (attempt >= RETRY_TRANSIENT_GH_FAILURE_ATTEMPTS || !retryable) {
        throw error;
      }
      sleep(
        RETRY_TRANSIENT_GH_FAILURE_BASE_DELAY_MS * attempt +
          Math.random() * RETRY_TRANSIENT_GH_FAILURE_BASE_DELAY_MS,
      );
    }
  }
}

/** Test seams for {@link collectFromGitHub} (#4110). */
export interface CollectFromGitHubDeps {
  /** Repository lookup, used unless both `--owner` and `--repo` are given. */
  resolveRepository?: () => { owner: string; repo: string };
  /** Sleep between transient-failure retries; the real sleep when omitted. */
  sleep?: (ms: number) => void;
  /** #5507: reads one pull request's changed files for the low-risk tier.
   * Called only for a pull request with no Copilot review under the default
   * Copilot bot. Defaults to {@link readChangedFileRecord}, which returns
   * `null` when the read throws. */
  readChangedFiles?: (
    owner: string,
    repo: string,
    prNumber: number,
  ) => ChangedFilesRecord | null;
}

/**
 * kurone-kito/idd-skill#5507: the production changed-file read. Returns the
 * pull request's record, or `null` when the read throws, including for a
 * malformed owner, repo, or number (`readChangedFilesForWindow` throws before
 * any read in that case). A `files-unknown` record is returned unchanged.
 */
function readChangedFileRecord(
  owner: string,
  repo: string,
  prNumber: number,
): ChangedFilesRecord | null {
  try {
    return readChangedFilesForWindow(owner, repo, [prNumber])[0] ?? null;
  } catch {
    return null;
  }
}

/**
 * kurone-kito/idd-skill#5507: the low-risk verdict of one pull request, read
 * only for a pull request with no Copilot review at all under the default
 * Copilot bot. Any other pull request reads nothing and returns `undefined`,
 * so its verdict keeps the shape it had before this child.
 *
 * The copilot reads follow the gate that `readAdvisoryWaitState`
 * (advisory-wait-state.mts) uses, which keeps its own copy: the REST requested
 * reviewers and the timeline are always read, and the GraphQL requested
 * reviewers only when neither already shows the primary bot pending.
 * advisory-convergence-fake-provider.test.mts pins the two copies together.
 * Each read has its own try. A thrown read makes the copilot state unknown,
 * and a thrown changed-file read makes the file list unknown, so both fail
 * closed through `lowRiskTierHead`.
 *
 * kurone-kito/idd-skill#5589: the changed-file record counts only when it names
 * `prHeadSha` and holds no renamed file (`changedFilesBoundToHead`); any other
 * record makes the file list unknown. `headStillCurrent` stays as a second
 * guard, but two equal head reads do not prove that the files describe the
 * head.
 *
 * kurone-kito/idd-skill#5524: a low-risk verdict is cross-checked against a
 * second read of the same changed files through the REST pair. The head check
 * runs after that read, so a head change during either read leaves the tier
 * `review-required`. See `crossCheckLowRiskTier` for the refusal rules.
 */
function collectLowRiskTier(input: {
  port: ProviderPort;
  prNumber: number;
  prHeadSha: string;
  reviews: ReviewPayload[];
  primaryBotLogin: string;
  readChangedFiles: () => ChangedFilesRecord | null;
  headStillCurrent: () => boolean;
}): ReturnType<typeof lowRiskTierHead> | undefined {
  // A reply-only review is skipped by `resolveLatestCopilotReviewClause`, so
  // any primary-bot review, reply-only included, must end the waiver here.
  if (
    input.reviews.some((review) =>
      isVerifiedCopilotAuthor(review.author, input.primaryBotLogin),
    ) ||
    !isDefaultCopilotPrimary(input.primaryBotLogin)
  ) {
    return undefined;
  }
  let readsKnown = true;
  let requestedReviewers: GhAuthorPayload[] = [];
  try {
    requestedReviewers = input.port
      .getChangeRequestRequestedReviewerLogins(input.prNumber)
      .map((login) => ({ login }));
  } catch {
    readsKnown = false;
  }
  let timelineEvents: Parameters<typeof computeCopilotPendingCoversHead>[0] =
    [];
  try {
    timelineEvents = input.port.getWorkItemTimeline(
      input.prNumber,
    ) as Parameters<typeof computeCopilotPendingCoversHead>[0];
  } catch {
    readsKnown = false;
  }
  const lastCopilotCommit = findLastCopilotReviewCommit(
    input.reviews,
    input.primaryBotLogin,
  );
  const copilotPendingCoversHead = computeCopilotPendingCoversHead(
    timelineEvents,
    input.prHeadSha,
    input.primaryBotLogin,
  );
  const graphqlAttempted =
    !isCopilotPending(requestedReviewers, input.primaryBotLogin) &&
    !(copilotPendingCoversHead && lastCopilotCommit !== input.prHeadSha);
  let graphqlRequestedReviewerLogins: string[] | null = null;
  if (graphqlAttempted) {
    try {
      graphqlRequestedReviewerLogins =
        input.port.getChangeRequestRequestedReviewerLoginsGraphql(
          input.prNumber,
        );
    } catch {
      readsKnown = false;
    }
  }
  const copilot = resolveCopilotPendingChecked({
    requestedReviewers,
    copilotPendingCoversHead,
    lastCopilotCommit,
    prHeadSha: input.prHeadSha,
    graphqlAttempted,
    graphqlRequestedReviewerLogins,
    primaryBotLogin: input.primaryBotLogin,
  });
  // A Copilot review that lands during collection is missing from the snapshot
  // taken before it. Read the reviews again after the copilot reads. A
  // primary-bot review found now, or a failed re-read, leaves no tier, so the
  // waiver stays off.
  let reviewAppearedDuringCollection = true;
  try {
    reviewAppearedDuringCollection = input.port
      .getChangeRequestReviewsWithHeadCommitDate(input.prNumber)
      .reviews.some((node) =>
        isVerifiedCopilotAuthor(
          { login: node.authorLogin, __typename: node.authorTypename },
          input.primaryBotLogin,
        ),
      );
  } catch {
    reviewAppearedDuringCollection = true;
  }
  if (reviewAppearedDuringCollection) return undefined;
  let changed: ChangedFilesRecord | null = null;
  try {
    changed = input.readChangedFiles();
  } catch {
    changed = null;
  }
  // kurone-kito/idd-skill#5589: the record must name the head it was read at,
  // and that head must be the one captured for this collection. A record that
  // does not (no head, another head, or a renamed file) is treated as unread,
  // so it cannot feed an exemption. `headStillCurrent` below stays as a second
  // guard, but it is not proof that these files describe the head.
  if (!changedFilesBoundToHead(changed, input.prHeadSha)) {
    changed = null;
  }
  const copilotInput = {
    known: readsKnown && copilot.known,
    pending: copilot.pending,
  };
  const verdict = lowRiskTierHead({ changed, copilot: copilotInput });
  // TypeScript does not narrow `changed` through `verdict.tier`, so the guard
  // checks both. A low-risk verdict always has a record, so this changes nothing.
  if (verdict.tier !== 'low-risk' || changed === null) return verdict;
  let independent: { paths: string[]; previousPaths: string[] } | null = null;
  try {
    independent = {
      paths: input.port.listChangeRequestChangedFiles(input.prNumber),
      previousPaths: input.port.listChangeRequestRenamedFromPaths(
        input.prNumber,
      ),
    };
  } catch {
    independent = null;
  }
  if (!input.headStillCurrent()) {
    return lowRiskTierHead({ changed: null, copilot: copilotInput });
  }
  // A Copilot review that lands during the independent read is missing from the
  // snapshot taken before it. Read the reviews again once both reads are done,
  // so such a review leaves no tier and the no-review waiver stays off.
  let reviewAppearedDuringReads = true;
  try {
    reviewAppearedDuringReads = input.port
      .getChangeRequestReviewsWithHeadCommitDate(input.prNumber)
      .reviews.some((node) =>
        isVerifiedCopilotAuthor(
          { login: node.authorLogin, __typename: node.authorTypename },
          input.primaryBotLogin,
        ),
      );
  } catch {
    reviewAppearedDuringReads = true;
  }
  // The requested reviewers can gain the primary bot during the reads too.
  // Read them once more after the reads. A pending or unreadable answer keeps
  // the tier but marks the Copilot state pending, so the waiver stays off.
  // The GraphQL list is read too, as the first pending check does. A null list
  // is a failed read here, so it counts as unknown.
  let requestState: 'clear' | 'pending' | 'unknown' = 'clear';
  try {
    const restPending = isCopilotPending(
      input.port
        .getChangeRequestRequestedReviewerLogins(input.prNumber)
        .map((login) => ({ login })),
      input.primaryBotLogin,
    );
    const graphqlLogins =
      input.port.getChangeRequestRequestedReviewerLoginsGraphql(input.prNumber);
    if (graphqlLogins === null) {
      requestState = 'unknown';
    } else {
      const graphqlPending = isCopilotPending(
        [...graphqlLogins],
        input.primaryBotLogin,
      );
      // The timeline signal of the first pending check is read again too.
      const timeline = input.port.getWorkItemTimeline(
        input.prNumber,
      ) as Parameters<typeof computeCopilotPendingCoversHead>[0];
      const timelinePending =
        computeCopilotPendingCoversHead(
          timeline,
          input.prHeadSha,
          input.primaryBotLogin,
        ) &&
        findLastCopilotReviewCommit(input.reviews, input.primaryBotLogin) !==
          input.prHeadSha;
      requestState =
        restPending || graphqlPending || timelinePending ? 'pending' : 'clear';
    }
  } catch {
    requestState = 'unknown';
  }
  // A review that lands during the reads, or a head that moved, leaves no tier.
  if (reviewAppearedDuringReads || !input.headStillCurrent()) return undefined;
  const checked = crossCheckLowRiskTier({
    verdict,
    first: changed,
    independent,
  });
  if (requestState === 'clear') return checked;
  return { ...checked, copilotPending: true };
}

/**
 * `createPort` is injectable (defaults to the real GitHub adapter) so a test
 * can drive this collection entry end to end against
 * `createFakeProviderAdapter` fixtures instead of a live `gh` process
 * (#2267 AC4's "unit tests exercise the PR-facing state machine with a fake
 * provider" -- see the exported `collectFromGitHub` used directly by
 * `advisory-convergence-fake-provider.test.mts`). `defaultDeps.collect`
 * (this file's own production wiring for `runAdvisoryConvergence`) never
 * passes a second argument, so it keeps using the real adapter unchanged.
 *
 * #4110: `deps` injects the repository lookup and the sleep between transient
 * retries, so a test can fail the lookup once and assert the retry without a
 * `gh` process or a real delay. The lookup and the six reads that already went
 * through `retryTransientGhFailure` go through `retryGhRead`, so the injected
 * sleep governs them. Two helpers this function calls keep their own retry
 * with the real sleep: the collaborator-permission read in
 * `resolveTrustedCollaboratorMarkerLogins` and `fetchPrAuthor`. The other port
 * reads are single-shot. A failure with no HTTP status is retried even when it
 * is permanent (for example, a missing `gh`), before it fails. Two failures
 * are never retried: a load-control refusal (#3586) and a paginated
 * response-limit failure (#3597). Without `deps`
 * the lookup is {@link resolveCurrentGithubRepository} and the sleep is the
 * real blocking sleep, which keeps the production call unchanged.
 */
export function collectFromGitHub(
  args: AdvisoryConvergenceArgs,
  createPort: (
    owner: string,
    repo: string,
  ) => ProviderPort = createGithubProviderAdapter,
  deps: CollectFromGitHubDeps = {},
): {
  inputs: AdvisoryConvergenceInputs;
  options: AdvisoryConvergenceOptions;
} {
  const {
    resolveRepository = resolveCurrentGithubRepository,
    sleep,
    readChangedFiles = readChangedFileRecord,
  } = deps;
  function retryGhRead<T>(task: () => T): T {
    return retryTransientGhFailure(task, { sleep });
  }
  // #4110: the lookup is a `gh` read like the others, so a transient failure
  // of its `gh repo view` fallback is retried instead of ending the verdict.
  const currentRepo =
    args.owner && args.repo ? null : retryGhRead(resolveRepository);
  const owner = args.owner || currentRepo?.owner || '';
  const repo = args.repo || currentRepo?.repo || '';
  const port = createPort(owner, repo);
  const viewerLogin = port
    .resolveViewerLoginSafeQuiet()
    .viewerLogin.toLowerCase();
  const rawConfig = loadIddConfig();
  // #3270: resolved once, early -- both `resolveClaimEvidence` below (the
  // claim-candidate disambiguation) and the returned `options.staleAgeMs`
  // (the main claim check further down) must honor the SAME configured
  // window, not silently fall back to the hardcoded 24h default the way
  // `filterResolvingClaimCandidates` alone used to.
  const staleAgeMs = readClaimStaleAgeMs(rawConfig);
  const { actors: configuredTrustedActors } = resolveTrustedMarkerActors({
    flagValue: args.trustedMarkerLogins,
    envValue: process.env.IDD_TRUSTED_MARKER_ACTORS,
    config: rawConfig,
  });
  const { logins: advisoryBotLogins } = resolveAdvisoryBotLogins({
    flagValue: args.advisoryBotLogins,
    envValue: process.env.IDD_ADVISORY_BOT_LOGINS,
    config: rawConfig,
  });
  const view = retryGhRead(() =>
    port.getChangeRequestConvergenceView(Number(args.prNumber)),
  );
  const prHeadSha = view.headSha.toLowerCase();
  const prHeadRefName = view.headRefName.trim();
  const prAuthorLogin = view.authorLogin.toLowerCase();
  const prUrl = view.url;
  const closingIssuesReferences = view.closingIssuesReferences as
    | ClosingIssueRefPayload[]
    | null;

  // Fetched here (ahead of `trustedMarkerLogins` below) so a collaborator's
  // marker-shaped PR comment can be detected before that set is used to
  // resolve `claimEvents` -- see `resolveTrustedCollaboratorMarkerLogins`.
  // #3246: `includeEditState` resolves each comment's GraphQL
  // `lastEditedAt` -- needed so the waiver evidence built from these PR
  // comments (below) can reject a body-edited external-check-waiver
  // marker. `claimCandidates`' own comments (fetched separately below)
  // deliberately do NOT opt in: the claim-marker family's own edit-state
  // consumer is a separate, sibling issue.
  const comments = retryGhRead(() =>
    port.listWorkItemComments(Number(args.prNumber), {
      includeEditState: true,
    }),
  ).map(toIssueCommentPayload);

  // #1344: collaborator-marker trust, matching `pre-merge-readiness.mts`'s
  // `readCollaboratorTrustEnabled` exactly, except reusing the already-
  // loaded `rawConfig` instead of a second `.github/idd/config.json` read
  // (`resolveCollaboratorMarkerTrust` and `loadIddConfig` are both already
  // null-safe, so no extra try/catch is needed for that simplification).
  const collaboratorTrustEnabled = resolveCollaboratorMarkerTrust(
    rawConfig,
    process.env.IDD_TRUST_COLLABORATOR_MARKERS,
  );

  const { reviews, headCommittedAt } = fetchReviewsAndHeadCommit(
    owner,
    repo,
    Number(args.prNumber),
    port,
  );
  // kurone-kito/idd-skill#3253: a sibling fetch, not an extension of the
  // one above -- fail-closed to `''` on any failure, never throws (see
  // `fetchHeadObservedAt`'s own doc comment), so no try/catch is needed
  // here even though the sibling `headCommittedAt` fetch stays deliberately
  // uncaught.
  const headObservedAt = fetchHeadObservedAt(
    owner,
    repo,
    Number(args.prNumber),
    port,
  );
  const baseThreads = fetchReviewThreads(port, Number(args.prNumber));

  // #1347: fetch every claim-issue candidate's raw comments (pure I/O)
  // BEFORE computing `trustedMarkerLogins`, so collaborator-marker trust
  // can be resolved from ALL candidates' comments -- not just whichever
  // one the presence-check below eventually picks. Folding trust only
  // from the already-picked candidate is circular: a lone candidate's
  // claim-establishing marker, authored by a login trusted only via
  // collaborator-marker trust, would never register as "active" for the
  // presence check to pick it in the first place, discarding the real
  // claim data before that trust is ever computed. See
  // `pickResolvingClaimEvents`'s doc comment for the full history.
  const claimCandidates = fetchClaimEventCandidates(
    port,
    args.claimIssueNumber,
    closingIssuesReferences,
  );

  // Deliberately NOT unioned with `advisoryBotLogins` here (unlike some
  // other locally-collected sets in this file that scope broader trust for
  // marker *parsing*): every sibling helper (advisory-wait-state.mts,
  // pre-merge-readiness.mts) keeps `trustedMarkerLogins` and
  // `advisoryBotLogins` disjoint, and this specific set also authorizes
  // `--assert`-gating external-check waivers (via `summarizeExternalCheck-
  // Waivers`, below) -- folding a configured advisory bot login in here
  // would let that bot's own comment count as a "maintainer-authorized"
  // waiver author.
  //
  // #1344/#1347: folds collaborator-marker trust over the UNION of PR
  // comments and EVERY claim-issue candidate's comments, matching
  // `pre-merge-readiness.mts`'s `[...comments, ...claimComments]` union in
  // spirit (extended here to all candidates, since this gate -- unlike
  // pre-merge-readiness.mts -- auto-discovers among several linked issues
  // rather than requiring a single explicit one). Scanning `comments`
  // alone would make `collaboratorTrustEnabled` a no-op for claim and
  // forced-handoff markers: those are always posted to the claim ISSUE,
  // never the PR (see `forced-handoff-marker.mts`), and
  // `applyClaimEvent`'s `isTrustedAuthor` gate runs before any
  // claim/forced-handoff parsing -- an untrusted-author's marker never
  // even reaches the authorization check.
  // kurone-kito/idd-skill#3250: the shared composition -- see
  // `buildEffectiveTrustedMarkerLogins`'s own doc comment for why the
  // collaborator-marker-trust discovery itself stays file-local
  // (loop-safety wrapped) while only the final combine step is shared.
  const trustedMarkerLogins = buildEffectiveTrustedMarkerLogins({
    viewerLogin,
    configuredTrustedActors,
    collaboratorMarkerLogins: collaboratorTrustEnabled
      ? resolveTrustedCollaboratorMarkerLogins(port, [
          ...comments,
          ...claimCandidates.flat(),
        ])
      : [],
  });
  // #3269: bounded second-pass GraphQL fetch, scoped to only advisory-bot
  // thread comments edited after their thread's latest IDD disposition
  // (see `selectAdvisoryThreadCommentIdsEditedAfterDisposition`'s own doc
  // comment) -- so the disposition-evidence check below (reusing
  // `summarizeDispositionEvidenceForGate`, `computeAdvisoryConvergenceVerdict`)
  // can verify a cosmetic edit (e.g. CodeRabbit's own comment-to-reply
  // marker rewrite) and date it by content activity instead of
  // `updatedAt`, which also moves on IDD's own hide-on-supersede
  // minimization (kurone-kito/idd-skill#3173). `isDispositionAuthor` here
  // is `trustedMarkerLogins` alone, matching this gate's own
  // `iddAgentLogins: trustedMarkerLogins` option below (this gate has no
  // separate "IDD agent" notion from "trusted marker actor") -- candidate
  // selection and freshness evaluation must agree on which comment
  // anchors "the disposition", or the two merge gates (this one and F2's
  // pre-merge-readiness.mts) could disagree. A fetch failure degrades to
  // no enrichment (today's `updatedAt` dating) rather than failing this
  // whole collection.
  const trustedMarkerLoginSet = new Set(trustedMarkerLogins);
  const editHistoryCandidateIds =
    selectAdvisoryThreadCommentIdsEditedAfterDisposition(baseThreads, {
      isDispositionAuthor: (login) => trustedMarkerLoginSet.has(login),
      advisoryBotLogins,
    });
  let editHistories: ProviderReviewThreadCommentEditHistory[] = [];
  if (editHistoryCandidateIds.length > 0) {
    try {
      editHistories = port.getReviewThreadCommentUserContentEdits(
        editHistoryCandidateIds,
      );
    } catch {
      // Fail closed to no enrichment -- every affected comment keeps
      // today's `updatedAt` dating (see
      // `resolveThreadCommentRevisionDatingOutcome`'s own "unverifiable"
      // outcome for an absent/incomplete history, protocol-helpers.mts).
    }
  }
  // Called unconditionally: returns `baseThreads` UNCHANGED (same
  // reference) when there is nothing to attach, matching
  // `pre-merge-readiness.mts`'s own identical pattern. The cast back to
  // `ReviewThreadPayload[]` is safe: `attachReviewThreadCommentEditHistories`
  // is deliberately typed over protocol-helpers.mts's generic `ThreadLike`
  // (the wider structural contract every review-thread consumer already
  // satisfies), but it only ever adds a `userContentEdits` property onto
  // an unchanged `baseThreads` comment or returns a thread verbatim --
  // never drops or narrows a field `ReviewThreadPayload` itself requires.
  const threads = attachReviewThreadCommentEditHistories(
    baseThreads,
    editHistories,
  ) as ReviewThreadPayload[];

  // #1810: delegates to `resolveClaimEvidence` (below `hasTrustedClaimMarker-
  // History`'s definition) instead of calling `pickResolvingClaimEvents` /
  // `classifyClaimCandidateAmbiguity` / `hasTrustedClaimMarkerHistory`
  // separately here -- see that function's doc comment for why this call
  // site's own compute-and-forward wiring needed a direct test, not just
  // the three underlying helpers.
  const { claimEvents, claimCandidateAmbiguous, claimMarkerHistoryPresent } =
    resolveClaimEvidence(
      claimCandidates,
      trustedMarkerLogins,
      Boolean(args.claimIssueNumber),
      staleAgeMs,
    );

  const primaryBotLogin = readAdvisoryPrimaryBotLogin();
  const deadlineMinutes = readAdvisoryConvergenceDeadlineMinutes();
  // #1511: bounded same-HEAD reroll cap, plus the existing pendingWindow
  // (reused, not a new duration knob) that bounds how long a reroll can
  // stay "in flight" before a caller may safely retry.
  const sameHeadRerollCap = readAdvisorySameHeadRerollCap();
  const { pendingWindowMinutes } = readAdvisoryWaitPolicy();
  // #1570/#1572: bounded per-PR-HEAD Copilot stall-recovery cycle cap and
  // 12h terminal-unavailability window, read independently of the five-key
  // `AdvisoryWaitPolicy` shape above for the same reason `sameHeadRerollCap`
  // is (see advisory-wait-policy.mts's own doc comments on each resolver).
  const recoveryCycleCap = readAdvisoryRecoveryCycleCap();
  // No manual cast: `normalizePolicyConfig`'s inferred return type already
  // carries `ciGate.externalCheckWaivers.{mode,maxValidity}` precisely (see
  // `external-check-waiver.mts`'s `NormalizedPolicy` alias for the same
  // pattern) -- re-declaring the shape here would silently stop tracking
  // that source of truth on drift.
  const policy = normalizePolicyConfig(rawConfig);
  // kurone-kito/idd-skill#2657 (Codex + Copilot review, PR #2895): read
  // directly from the already-loaded `rawConfig` rather than a second
  // `.github/idd/config.json` read (see the reviewPolicy read below for
  // the same convention) -- `normalizePolicyConfig` does not carry
  // `helperRuntime` through its own normalized shape, since that section
  // is validated (not defaulted) elsewhere (`policy-helpers.mts`).
  const rawHelperRuntime = (rawConfig as { helperRuntime?: unknown } | null)
    ?.helperRuntime;
  const helperRuntimeProfile =
    rawHelperRuntime &&
    typeof rawHelperRuntime === 'object' &&
    typeof (rawHelperRuntime as { profile?: unknown }).profile === 'string'
      ? (rawHelperRuntime as { profile: string }).profile
      : undefined;

  // Resolved once and reused below AND in the returned `options.now` --
  // #2353 (Codex review on PR #2370): the declaration-validity read must
  // evaluate at the SAME instant the rest of this verdict does (deadline,
  // waiver expiry, terminal evidence), or a `--now`-overridden invocation
  // (deterministic replay, tests) would resolve `outageDeclarationActive`
  // against the real wall clock instead, an inconsistency within the same
  // verdict.
  const resolvedNow =
    args.now || new Date().toISOString().replace('.000Z', 'Z');

  // #2353: resolve whether a repository-scoped `providerOutage.
  // declarationTarget` declaration is active for THIS gate's own selector
  // (`idd-advisory-convergence` -- see idd-advisory-wait.instructions.md's
  // "Sustained outage" note). Fails closed to inactive on ANY error (unset
  // target, unreadable/unparseable comments, authority-lookup failure),
  // matching `prFirstCommitAt` below: a transient fetch failure must never
  // widen what this gate accepts. Resolved BEFORE `terminalWindowMinutes`
  // (#2554): the SAME `.active` verdict now also gates the declaration-
  // scoped terminal-window override below, not just `outageRelief` further
  // down.
  let outageDeclarationActive = false;
  const outageDeclarationTargetIssue =
    policy?.providerOutage?.declarationTarget;
  if (outageDeclarationTargetIssue) {
    try {
      // #3249: `includeEditState` so `resolveProviderOutageDeclaration` can
      // reject a body-edited declaration marker. Safe inside this
      // function's existing fail-closed try/catch below: a GraphQL failure
      // here degrades `outageDeclarationActive` to `false`, never a crash.
      const declarationComments = retryGhRead(() =>
        port.listWorkItemComments(outageDeclarationTargetIssue, {
          includeEditState: true,
        }),
      ).map(toIssueCommentPayload);
      const authorityOf = (actorLogin: string): AuthorityEvidence =>
        normalizeAuthorityEvidence(
          resolveCollaboratorAuthority({ owner, repo, actor: actorLogin }),
          actorLogin,
          owner,
          policy.ciGate.externalCheckWaivers.authorityPolicy,
        );
      outageDeclarationActive = resolveProviderOutageDeclaration({
        declarationTargetConfigured: true,
        comments: declarationComments,
        service: ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        policy,
        authorityOf,
        now: new Date(resolvedNow),
      }).active;
    } catch {
      outageDeclarationActive = false;
    }
  }
  // #2554: shortens to `advisoryWait.providerOutage.terminalWindow` only
  // while `outageDeclarationActive` (just above) holds for THIS gate's own
  // selector; otherwise falls through to the unconditional
  // `advisoryWait.terminalWindow` value, byte-identical to before this
  // change. `recoveryCycleCap` above is deliberately untouched -- the issue
  // scopes this override to the terminal-window duration alone.
  //
  // Schema-validated first (Copilot review, PR #2564 round 3): the prior
  // `readAdvisoryTerminalWindowMinutes()` call re-read
  // `.github/idd/config.json` itself and failed closed to the default
  // whenever the `advisoryWait` section was schema-invalid for ANY reason.
  // Passing `rawConfig` straight to the pure resolver would silently drop
  // that validation -- an unrelated invalid key elsewhere in `advisoryWait`
  // could then let a stale `terminalWindow` value through instead of
  // falling back, exactly the same validate-before-resolve gate
  // `pre-merge-readiness.mts`'s own `advisoryWaitConfig` variable already
  // applies.
  const validatedAdvisoryWaitConfig = advisoryWaitSectionIsValid(rawConfig)
    ? rawConfig
    : {};
  const terminalWindowMinutes = resolveEffectiveAdvisoryTerminalWindowMinutes({
    config: validatedAdvisoryWaitConfig,
    declarationActive: outageDeclarationActive,
  });

  // #1344: forced-handoff-aware claim resolution, matching
  // `pre-merge-readiness.mts` exactly, except reading `forcedHandoff.mode`/
  // `authorityPolicy` off the already-loaded/normalized `policy` above
  // instead of `readForcedHandoffMode()`/`readForcedHandoffAuthorityPolicy()`
  // (each of which independently re-reads and re-parses
  // `.github/idd/config.json`) -- `readForcedHandoffPolicy`
  // (collaborator-permission.mts) computes those two fields via the exact
  // same `normalizePolicyConfig` call, so `policy.forcedHandoff.*` is
  // identical, not an approximation.
  const forcedHandoffAuthorityPolicy = policy.forcedHandoff.authorityPolicy;
  const forcedHandoffEnabled = policy.forcedHandoff.mode === 'human-gated';
  const forcedHandoffPermissionCache: CollaboratorPermissionCache = new Map();
  // Part B (#1058): an issue-only handoff that predates the PR is honored
  // even against a PR-backed claim. It is the earliest first commit over every
  // open PR that backs the claim (#3998), matching the merge gate and Resume.
  // Resolved only when forced handoffs are enabled, and fails closed to `null`
  // (reject) on any lookup/parse error so a transient commits-API failure never
  // widens what this gate accepts. The linked-PR lookup runs only when an
  // issue-only handoff is among the claim candidates' comments.
  const hasIssueOnlyForcedHandoff = claimCandidates.some((comments) =>
    comments.some(
      (comment) =>
        parseForcedHandoffComment(
          String(comment.body ?? ''),
          String(comment.created_at ?? ''),
        )?.contextScope === 'issue-only',
    ),
  );
  // Every claim issue this gate may judge: the explicit one, else each closing
  // issue the claim candidates were loaded from (#3998).
  const claimIssueNumbers: number[] = args.claimIssueNumber
    ? [args.claimIssueNumber]
    : [
        ...new Set(
          (closingIssuesReferences ?? [])
            .map((ref) => ref?.number)
            .filter((number): number is number => Number.isInteger(number)),
        ),
      ];
  let prFirstCommitAt: string | null = null;
  if (forcedHandoffEnabled) {
    try {
      const prCommits = retryGhRead(() =>
        port.listChangeRequestCommits(Number(args.prNumber)),
      ) as PrCommitPayload[];
      prFirstCommitAt = hasIssueOnlyForcedHandoff
        ? resolveClaimPrFirstCommitAt(
            port,
            claimIssueNumbers,
            `${owner}/${repo}`,
            Number(args.prNumber),
            prCommits,
          )
        : resolvePrFirstCommitAt(prCommits);
    } catch {
      prFirstCommitAt = null;
    }
  }
  const convergenceScope =
    policy?.advisoryWait?.convergenceScope === 'idd-claimed'
      ? 'idd-claimed'
      : 'all-prs';

  // #1906: opt-in, off by default, and only ever consulted under
  // `all-prs` scope (`idd-claimed` never reaches the new applicability
  // branch -- see `computeAdvisoryConvergenceVerdict`). Fetch the PR's
  // own author `__typename` only when BOTH the flag is enabled AND
  // scope is `all-prs`, so a repository that enables the flag under
  // `idd-claimed` (where it can never apply) still pays for zero extra
  // GraphQL round trips, matching the "no behavior/cost change unless
  // genuinely applicable" goal the plain opt-in-off case already gets.
  // Fails closed to `false` ("not a Bot-typed author", today's
  // `applicable`/`all-prs` outcome) on any fetch error, matching
  // `prFirstCommitAt` above: a transient GraphQL failure must never
  // widen what this gate accepts.
  const exemptBotAuthoredPrs = policy.advisoryWait.exemptBotAuthoredPrs;
  // #2137: forward any string (including invalid enum values).
  // Non-string / absent stay undefined. computeAdvisoryConvergenceVerdict
  // treats only exact human-required / no-advisory / quiet-window as
  // skip, so an invalid string still keeps today's Copilot /
  // primaryBotLogin applicability.
  //
  // #2267: a provider that declares its `advisory-review` capability
  // unsupported (a non-GitHub adapter with no equivalent advisory
  // reviewer) coerces this gate to the same `'no-advisory'` skip a
  // repository can already opt into by config -- reusing the #2137-tested
  // skip path instead of adding a second one, and inert for GitHub, whose
  // adapter always declares every capability supported (see
  // `listCapabilityDeclarations`).
  const advisoryReviewDeclaration = port
    .listCapabilityDeclarations()
    .find((declaration) => declaration.group === 'advisory-review');
  const advisoryReviewUnsupported = Boolean(
    advisoryReviewDeclaration &&
      evaluateProviderCapabilityOutcome(advisoryReviewDeclaration) ===
        'not_applicable',
  );
  const reviewPolicy = advisoryReviewUnsupported
    ? 'no-advisory'
    : typeof rawConfig?.reviewPolicy === 'string'
      ? rawConfig.reviewPolicy
      : undefined;
  let prAuthorIsBot = false;
  if (exemptBotAuthoredPrs && convergenceScope === 'all-prs') {
    try {
      prAuthorIsBot =
        fetchPrAuthor(port, Number(args.prNumber))?.__typename === 'Bot';
    } catch {
      prAuthorIsBot = false;
    }
  }

  // kurone-kito/idd-skill#2657: pre-resolve `GET
  // /repos/{owner}/{repo}/actions/runs/{run-id}` evidence for any
  // self-referential-bootstrap-auto waiver candidate marker, so the pure
  // verdict function performs no I/O of its own. A cheap, network-free
  // local scan (marker-shape prefix test + author/reason/run-id/HEAD
  // parse) narrows this to the small set of comments that could
  // possibly be this waiver kind before paying for one Actions-run
  // lookup per DISTINCT run id among them -- expiry/claim trust is
  // verified later, inside `computeAdvisoryConvergenceVerdict`; this
  // scan is a cost optimization only, never the authoritative check.
  // The author check (Copilot review, PR #2895) is still required here,
  // not merely redundant with the authoritative one: without it, any
  // commenter could post arbitrarily many fake same-reason markers with
  // distinct `run-id:` values and force this required check to spend
  // one Actions-run lookup per fake id on every assert invocation --
  // individually fail-closed, but a real drain on the repository-shared
  // `GITHUB_TOKEN` rate-limit budget.
  //
  // kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 5): the
  // author check alone does not bound the COUNT of lookups -- a
  // same-repository PR-authored `pull_request` workflow with
  // `issues: write` can still post as `github-actions[bot]` (that
  // token's permissions are not fork-restricted for a same-repository
  // PR) and spam arbitrarily many distinct fake `run-id:` values under
  // the correct reason token, each costing a separate serialized
  // Actions API call. A local, network-free HEAD-SHA match against
  // this PR's OWN current HEAD closes most of this cheaply --
  // `renderExternalCheckWaiverComment` always binds a genuine marker to
  // the HEAD it was posted for -- but a same-HEAD flood is still
  // possible, so a hard cap on the number of distinct run ids ever
  // looked up remains necessary too.
  //
  // kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 6): an
  // EARLIEST-first cap (this file's own prior revision) is exactly as
  // exploitable as a LATEST-first one, just from the opposite
  // direction -- a same-repository attacker workflow that wins the race
  // to post before the trusted posting job finishes can crowd out the
  // genuine, later marker just as reliably as a late flood could crowd
  // out an early one. No selection ORDER can fully close this without
  // an API call per candidate, which is the exact cost this prefilter
  // exists to avoid. This is a bounded-cost, defense-in-depth
  // optimization, never the authoritative check -- `autoWaiverValid`
  // below still requires independent Actions-run/allowlist
  // verification regardless of what this prefilter selects, and the
  // existing maintainer-authorized waiver remains available as the
  // documented escape hatch on the rare PR where a flood genuinely
  // exhausts this budget. Twenty is a deliberately generous bound
  // (versus the "at most one legitimate marker per relevant push"
  // steady state) that keeps worst-case API cost small and safe while
  // making a reliable crowd-out require posting dozens of distinct
  // spam comments on the PR -- conspicuous, and itself rate-limited by
  // GitHub's own comment-creation API, unlike an unbounded lookup loop.
  // kurone-kito/idd-skill#2912: this same bound now also caps a SECOND
  // and THIRD lookup per run id (`getWorkflowRunJobs`, for
  // `verifySelfReferentialBootstrapWaiverProvenance`; and
  // `listWorkflowRunArtifacts`, for
  // `verifySelfReferentialBootstrapWaiverArtifactBinding`), so worst-case
  // cost is up to 3 * MAX_AUTO_WAIVER_RUN_LOOKUPS Actions-API calls, not
  // a new, separately-bounded budget of its own.
  const MAX_AUTO_WAIVER_RUN_LOOKUPS = 20;
  const autoWaiverCandidates: { runId: string; createdAt: string }[] = [];
  const seenAutoWaiverRunIds = new Set<string>();
  // kurone-kito/idd-skill#2912 (round 2, extended round 3): collected
  // over EVERY qualifying comment (not deduplicated by
  // `seenAutoWaiverRunIds`, which exists only to bound the number of
  // Actions-API lookups), each paired with its own comment `id` AND
  // (round 3) a SHA-256 digest of its own live body --
  // `verifySelfReferentialBootstrapWaiverArtifactBinding` needs the id
  // to correlate a `.valid` evidence entry (which carries no id of its
  // own) back to the specific live comment it came from, and the body
  // digest to detect whether that specific comment's content has since
  // been edited in place (round 2's id-only binding could not). See
  // `AdvisoryConvergenceInputs.autoWaiverRunIdCandidates`'s own doc
  // comment for the full correlation contract.
  const autoWaiverRunIdCandidates = new Map<
    string,
    { id: string; createdAt: string; bodyDigest: string }[]
  >();
  for (const comment of comments) {
    const body = String(comment.body ?? '');
    if (!/^<!--\s*idd-external-check-waiver:/i.test(body)) {
      continue;
    }
    const authorLogin = String(comment.author?.login ?? '')
      .trim()
      .toLowerCase();
    if (authorLogin !== 'github-actions[bot]') {
      continue;
    }
    const createdAt = String(comment.createdAt ?? '');
    const parsed = parseExternalCheckWaiverComment(body, createdAt);
    // kurone-kito/idd-skill#2657 (Copilot review, PR #2895): `parsed.runId`
    // is attacker-controlled comment text (the marker's `run-id:` field is
    // never percent-decoded or otherwise sanitized -- see
    // ParsedExternalCheckWaiver.runId's own doc comment), and
    // `getWorkflowRun` interpolates it directly into a `gh api` REST path
    // (`repos/{owner}/{repo}/actions/runs/{runId}`). A same-repository
    // workflow (the same threat model MAX_AUTO_WAIVER_RUN_LOOKUPS's own doc
    // comment above already covers) could otherwise post a bot-authored
    // marker whose run-id contains `/`, `?`, or other path syntax and steer
    // this bounded lookup at an unintended API path instead of a single
    // Actions run. Validate the token is a canonical positive integer --
    // the same shape `ci-wait-policy.mts`'s `--run-id` already requires --
    // before it is ever eligible to become a lookup key; a malformed token
    // fails closed here exactly like every other invalid input in this
    // file, rather than reaching the API call at all.
    // kurone-kito/idd-skill#2657 (Copilot review, PR #2895, round 13): also
    // require `parsed.checkSelector` to EXACTLY equal
    // `ADVISORY_CONVERGENCE_CHECK_SELECTOR` (never a glob/broader match --
    // the genuine self-waiver job always posts this exact selector).
    // Without this, a same-repository `pull_request`-triggered workflow
    // (runs PR-controlled code, unlike the trusted `pull_request_target`
    // verdict job) could post up to `MAX_AUTO_WAIVER_RUN_LOOKUPS` bot-
    // authored markers with the reserved reason and current HEAD but an
    // arbitrary `checkSelector`, consuming the entire bounded lookup
    // budget before the genuine marker is ever considered -- a denial-of-
    // service on this deliberately-bounded mechanism.
    if (
      parsed &&
      parsed.reason === SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON &&
      parsed.checkSelector === ADVISORY_CONVERGENCE_CHECK_SELECTOR &&
      parsed.runId &&
      parseCanonicalIntegerOrNull(parsed.runId) !== null &&
      String(parsed.headSha ?? '')
        .trim()
        .toLowerCase() === prHeadSha
    ) {
      // kurone-kito/idd-skill#2912 (round 2, extended round 3): every
      // qualifying comment's own `id`/`createdAt`/`bodyDigest` triple is
      // recorded against its cited run id, regardless of whether this is
      // the first (lookup-triggering) sighting. Appended via `.push`,
      // not a spread-rebuild, so this stays linear in the comment count
      // (Copilot review, PR #2914). `digestExternalCheckWaiverMarkerBody`
      // hashes `body` verbatim -- the exact string this scan already read
      // from the live comment -- never a locally-reconstructed one, the
      // same API-returned-body-on-both-sides contract that function's
      // own doc comment requires.
      const candidateList = autoWaiverRunIdCandidates.get(parsed.runId);
      const candidate = {
        id: String(comment.id ?? ''),
        createdAt,
        bodyDigest: digestExternalCheckWaiverMarkerBody(body),
      };
      if (candidateList) {
        candidateList.push(candidate);
      } else {
        autoWaiverRunIdCandidates.set(parsed.runId, [candidate]);
      }
      if (!seenAutoWaiverRunIds.has(parsed.runId)) {
        seenAutoWaiverRunIds.add(parsed.runId);
        autoWaiverCandidates.push({ runId: parsed.runId, createdAt });
      }
    }
  }
  const autoWaiverRunIds = new Set(
    autoWaiverCandidates
      .sort((left, right) => left.createdAt.localeCompare(right.createdAt))
      .slice(0, MAX_AUTO_WAIVER_RUN_LOOKUPS)
      .map((candidate) => candidate.runId),
  );
  const autoWaiverRunLookups: NonNullable<
    AdvisoryConvergenceInputs['autoWaiverRunLookups']
  > = {};
  for (const runId of autoWaiverRunIds) {
    try {
      const raw = port.getWorkflowRun(owner, repo, runId) as {
        path?: string | null;
        head_sha?: string | null;
        head_repository?: { full_name?: string | null } | null;
        event?: string | null;
      };
      autoWaiverRunLookups[runId] = {
        path: raw?.path ?? null,
        headSha: raw?.head_sha ?? null,
        repositoryFullName: raw?.head_repository?.full_name ?? null,
        event: raw?.event ?? null,
      };
    } catch (error) {
      // Fail closed per run id: a lookup failure (unknown run, transient
      // API error) must never crash the whole collection, and
      // `verifySelfReferentialBootstrapWaiverRun` already treats an
      // `{error}` entry the same as an absent one -- always a rejection.
      autoWaiverRunLookups[runId] = {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // kurone-kito/idd-skill#2912: a second, per-run-id lookup sharing the
  // exact same `autoWaiverRunIds` budget as the run-metadata lookup
  // above (so worst case doubles the lookup call count, still bounded
  // by `MAX_AUTO_WAIVER_RUN_LOOKUPS`) -- see
  // `AdvisoryConvergenceInputs.autoWaiverRunJobLookups`'s own doc
  // comment for why the run-metadata lookup alone is insufficient.
  const autoWaiverRunJobLookups: NonNullable<
    AdvisoryConvergenceInputs['autoWaiverRunJobLookups']
  > = {};
  for (const runId of autoWaiverRunIds) {
    try {
      const raw = port.getWorkflowRunJobs(owner, repo, runId) as {
        jobs?:
          | {
              name?: string | null;
              steps?:
                | {
                    name?: string | null;
                    conclusion?: string | null;
                    started_at?: string | null;
                    completed_at?: string | null;
                  }[]
                | null;
            }[]
          | null;
      };
      const selfWaiverJob = (raw?.jobs ?? []).find(
        (job) => job?.name === SELF_REFERENTIAL_WAIVER_JOB_ID,
      );
      const postStep = (selfWaiverJob?.steps ?? []).find(
        (step) => step?.name === SELF_REFERENTIAL_WAIVER_POST_STEP_NAME,
      );
      autoWaiverRunJobLookups[runId] = {
        conclusion: postStep?.conclusion ?? null,
        startedAt: postStep?.started_at ?? null,
        completedAt: postStep?.completed_at ?? null,
      };
    } catch (error) {
      // Fail closed per run id, mirroring the run-metadata lookup above:
      // a lookup failure must never crash the whole collection, and
      // `verifySelfReferentialBootstrapWaiverProvenance` already treats
      // an `{error}` entry the same as an absent one -- always a
      // rejection.
      autoWaiverRunJobLookups[runId] = {
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  // kurone-kito/idd-skill#2912 (round 2, extended round 3): a THIRD
  // per-run-id lookup sharing the exact same `autoWaiverRunIds` budget
  // as the two above (so worst case triples the lookup call count,
  // still bounded by `MAX_AUTO_WAIVER_RUN_LOOKUPS`) -- recovers the SET
  // of `(comment id, body digest)` bindings the cited run's own trusted
  // job execution recorded posting, via the artifact-name convention
  // `SELF_REFERENTIAL_WAIVER_ARTIFACT_NAME_PREFIX` documents (round 3
  // extended that convention with a trailing `-<body-digest>` segment).
  // See `AdvisoryConvergenceInputs.autoWaiverRunArtifactBindings`'s own
  // doc comment for why this closes a gap the run-metadata and
  // job-provenance lookups above cannot.
  const autoWaiverArtifactNamePattern = new RegExp(
    `^${SELF_REFERENTIAL_WAIVER_ARTIFACT_NAME_PREFIX}([1-9][0-9]*)-([0-9a-f]{64})$`,
  );
  const autoWaiverRunArtifactBindings: NonNullable<
    AdvisoryConvergenceInputs['autoWaiverRunArtifactBindings']
  > = {};
  for (const runId of autoWaiverRunIds) {
    try {
      const raw = port.listWorkflowRunArtifacts(owner, repo, runId) as {
        artifacts?: { name?: string | null }[] | null;
      };
      const bindings: { id: string; bodyDigest: string }[] = [];
      for (const artifact of raw?.artifacts ?? []) {
        const match = autoWaiverArtifactNamePattern.exec(
          String(artifact?.name ?? ''),
        );
        if (match) {
          bindings.push({
            id: match[1] as string,
            bodyDigest: match[2] as string,
          });
        }
      }
      autoWaiverRunArtifactBindings[runId] = bindings;
    } catch {
      // Fail closed per run id, mirroring the two lookups above: a
      // lookup failure must never crash the whole collection, and an
      // empty trusted-binding set already means "nothing trusted" to
      // `verifySelfReferentialBootstrapWaiverArtifactBinding` -- no
      // separate `{error}` union variant is needed here.
      autoWaiverRunArtifactBindings[runId] = [];
    }
  }

  // kurone-kito/idd-skill#2657 (Codex review, PR #2895): in every
  // repository other than this source repository, fetched only when a
  // candidate marker exists (same cost-optimization scope as the run-id
  // lookups above); this source repository fetches the paths on every
  // run (kurone-kito/idd-skill#4015, see the comment above the fetch
  // below) -- see `AdvisoryConvergenceInputs.changedFilePaths`'s
  // doc comment for why the pure verdict function needs this
  // independent evidence rather than trusting the posting job's own
  // internal allowlist check.
  // kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 12): merge in
  // `listChangeRequestRenamedFromPaths` too -- the general-purpose
  // `listChangeRequestChangedFiles` deliberately no longer includes a
  // renamed file's OLD path (see that port method's own doc comment for
  // the CODEOWNERS-pollution incident this split fixes), but this
  // specific allowlist check still needs it: a rename-shaped checker
  // repair away from an allowlisted path must still be recognized.
  // kurone-kito/idd-skill#3330: computed outside the returned object.
  // A call-site source pin matches `inputs: { ... prAuthorIsBot ... }`
  // and rejects a `}` before that field.
  const loopMembership = classifyCollectedLoopMembership({
    port,
    prNumber: Number(args.prNumber),
    owner,
    repo,
    closingIssuesReferences,
    claimCandidates,
    explicitIssueNumber: args.claimIssueNumber,
    prComments: comments,
    trustedMarkerLogins,
    collaboratorTrustEnabled,
    claimValidation: {
      forcedHandoffEnabled,
      isAuthorizedForcedHandoff: (forcedBy: string) =>
        isAuthorizedForcedHandoffActor(
          owner,
          repo,
          forcedBy,
          forcedHandoffAuthorityPolicy,
          forcedHandoffPermissionCache,
        ),
      expectedLinkedPrs: [String(args.prNumber), prUrl].filter(Boolean),
      prFirstCommitAt,
      staleAgeMs,
    },
  });

  // kurone-kito/idd-skill#4015: always fetched in a repository with a
  // decision-rule list (only this source repository), so
  // `waiver.decisionRuleFilesTouched` is real evidence rather than a
  // missing list read as `false`, and a trusted approval of a decision-rule
  // diff counts even when no auto-waiver marker was posted (Copilot review,
  // PR #4044).
  const needsDecisionRuleEvidence =
    resolveSelfReferentialDecisionRuleFiles(
      owner && repo ? `${owner}/${repo}` : '',
    ).length > 0;
  const changedFilePaths =
    autoWaiverRunIds.size > 0 || needsDecisionRuleEvidence
      ? [
          ...retryGhRead(() =>
            port.listChangeRequestChangedFiles(Number(args.prNumber)),
          ),
          ...retryGhRead(() =>
            port.listChangeRequestRenamedFromPaths(Number(args.prNumber)),
          ),
        ]
      : undefined;

  // #5507: the low-risk tier. Reads happen only for a pull request with no
  // Copilot review under the default Copilot bot (see collectLowRiskTier).
  const lowRiskTier = collectLowRiskTier({
    port,
    prNumber: Number(args.prNumber),
    prHeadSha,
    reviews,
    primaryBotLogin,
    readChangedFiles: () =>
      readChangedFiles(owner, repo, Number(args.prNumber)),
    // The file list counts only while the head is still the one the verdict
    // uses. A push before or during either changed-file read makes the tier
    // review-required, so the waiver fails closed (kurone-kito/idd-skill#5524).
    headStillCurrent: () => {
      try {
        return (
          port
            .getChangeRequestHeadShaAndAuthor(Number(args.prNumber))
            .headSha.trim()
            .toLowerCase() === prHeadSha
        );
      } catch {
        return false;
      }
    },
  });

  return {
    inputs: {
      prNumber: Number(args.prNumber),
      prHeadSha,
      reviews,
      threads,
      comments,
      claimEvents,
      claimMarkerHistoryPresent,
      claimCandidateAmbiguous,
      loopMembership,
      prAuthorIsBot,
      ...(lowRiskTier !== undefined ? { lowRiskTier } : {}),
      autoWaiverRunLookups,
      autoWaiverRunJobLookups,
      autoWaiverRunIdCandidates: Object.fromEntries(autoWaiverRunIdCandidates),
      autoWaiverRunArtifactBindings,
      changedFilePaths,
    },
    options: {
      now: resolvedNow,
      primaryBotLogin,
      trustedMarkerLogins,
      advisoryBotLogins,
      convergenceScope,
      exemptBotAuthoredPrs,
      reviewPolicy,
      prHeadRefName,
      prAuthorLogin,
      headCommittedAt,
      headObservedAt,
      deadlineMinutes,
      waiverMode: String(
        policy?.ciGate?.externalCheckWaivers?.mode ?? 'disabled',
      ),
      waiverMaxValidity: String(
        policy?.ciGate?.externalCheckWaivers?.maxValidity ?? 'PT24H',
      ),
      waiverCheckSelector: ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      waiverAuthorityPolicy: String(
        policy?.ciGate?.externalCheckWaivers?.authorityPolicy ??
          'owners-and-maintainers-only',
      ),
      resolveWaiverAuthority: (
        login: string,
      ): ExternalCheckWaiverAuthorityLookup =>
        port.getCollaboratorPermission(login),
      waivableSelectors: policy?.ciGate?.externalChecks?.waivable ?? [],
      repositoryFullName: owner && repo ? `${owner}/${repo}` : '',
      helperRuntimeProfile,
      decisionRuleApproverLogins: configuredTrustedActors,
      outageDeclarationActive,
      sameHeadRerollCap,
      pendingWindowMinutes,
      recoveryCycleCap,
      terminalWindowMinutes,
      forcedHandoffEnabled,
      triageRecord: policy.critiqueLoop.triageRecord,
      isAuthorizedForcedHandoff: (forcedBy: string) =>
        isAuthorizedForcedHandoffActor(
          owner,
          repo,
          forcedBy,
          forcedHandoffAuthorityPolicy,
          forcedHandoffPermissionCache,
        ),
      expectedLinkedPrs: [String(args.prNumber), prUrl].filter(Boolean),
      prFirstCommitAt,
      staleAgeMs,
    },
  };
}

/**
 * Fetch one issue's comments and normalize them to the `author.login` /
 * `createdAt` shape `resolveActiveClaim`/`applyClaimEvent`
 * (`protocol-helpers.mts`) require. Unlike `summarizeDispositionEvidence-
 * ForGate` / `summarizeExternalCheckWaivers`, the claim resolver has NO
 * `user.login` / `created_at` REST fallback (`event.author?.login ?? ''`,
 * `event.createdAt ?? ''`, verbatim) -- passing raw `gh api` REST comments
 * through unnormalized silently resolves `activeClaimPresent: false` for
 * every real claim, breaking the entire waiver escape hatch without any
 * error. `pre-merge-readiness.mts`'s own `normalizeClaimComment` does the
 * same normalization for the identical reason; mirrored here rather than
 * imported since it is not exported.
 */
function fetchClaimComments(
  port: ProviderPort,
  issueNumber: number,
): IssueCommentPayload[] {
  return port
    .listWorkItemComments(issueNumber, { includeEditState: true })
    .map((comment) => ({
      body: comment.body,
      createdAt: comment.createdAt,
      author: { login: comment.authorLogin },
      lastEditedAt: comment.lastEditedAt,
    }));
}

/**
 * Fetch the claim-issue candidate(s)' raw comment streams -- pure I/O, no
 * trust judgment. When `explicitIssueNumber` (`--claim-issue`) is given,
 * fetch it alone -- no ambiguity to resolve. Otherwise a PR can close more
 * than one issue (`pr.closingIssuesReferences`), so fetch every candidate's
 * comments; {@link pickResolvingClaimEvents} disambiguates them afterward.
 *
 * Split out from a single `resolveClaimEvents` (#1344) so the
 * `trustedMarkerLogins` used for disambiguation can be computed from ALL
 * candidates' comments first (see the `collectFromGitHub` call site) --
 * #1347 found that resolving trust from only the eventually-picked
 * candidate is circular: a lone candidate's claim-establishing marker,
 * authored by a login trusted only via collaborator-marker trust, would
 * never be recognized as "active" long enough to be picked in the first
 * place, discarding the real claim data before that trust is ever folded
 * in.
 */
function fetchClaimEventCandidates(
  port: ProviderPort,
  explicitIssueNumber: number | null,
  refs: ClosingIssueRefPayload[] | null | undefined,
): IssueCommentPayload[][] {
  if (explicitIssueNumber) {
    return [fetchClaimComments(port, explicitIssueNumber)];
  }
  const candidateNumbers = [
    ...new Set(
      (refs ?? [])
        .map((ref) => ref?.number)
        .filter((n): n is number => Number.isInteger(n)),
    ),
  ];
  return candidateNumbers.map((issueNumber) =>
    fetchClaimComments(port, issueNumber),
  );
}

/**
 * kurone-kito/idd-skill#3330: membership for a `none` waiver, from evidence
 * `collectFromGitHub` already loaded. An explicit `--claim-issue` that does
 * not cover every closing reference is re-fetched so a claim on an
 * unlisted closing issue still fails closed to in-loop. That refetch folds
 * collaborator-marker trust over the new streams before claim resolution,
 * and claim presence uses the same `summarizeClaimValidation` options as
 * the verdict (forced handoff, linkage, stale age), not the thin
 * `resolveActiveClaim` overload.
 */
function classifyCollectedLoopMembership({
  port,
  prNumber,
  owner,
  repo,
  closingIssuesReferences,
  claimCandidates,
  explicitIssueNumber,
  prComments,
  trustedMarkerLogins,
  collaboratorTrustEnabled,
  claimValidation,
}: {
  port: ProviderPort;
  prNumber: number;
  owner: string;
  repo: string;
  closingIssuesReferences: ClosingIssueRefPayload[] | null;
  claimCandidates: IssueCommentPayload[][];
  explicitIssueNumber: number | null;
  prComments: IssueCommentPayload[];
  trustedMarkerLogins: string[];
  collaboratorTrustEnabled: boolean;
  claimValidation: {
    forcedHandoffEnabled: boolean;
    isAuthorizedForcedHandoff: (forcedBy: string) => boolean;
    expectedLinkedPrs: string[];
    prFirstCommitAt: string | null;
    staleAgeMs: number;
  };
}): PrLoopMembership {
  const closingIssueNumbers = resolveClosingIssueNumbersForClassifier(
    closingIssuesReferences,
    owner,
    repo,
  );
  let closingIssueClaimState: 'present' | 'none' | 'unknown' = 'none';
  let effectiveTrusted = trustedMarkerLogins;
  if (closingIssueNumbers && closingIssueNumbers.length > 0) {
    const explicitCovers =
      explicitIssueNumber === null ||
      (closingIssueNumbers.length === 1 &&
        closingIssueNumbers[0] === explicitIssueNumber);
    const streams = explicitCovers
      ? claimCandidates
      : fetchClaimEventCandidates(port, null, closingIssuesReferences);
    if (!explicitCovers && collaboratorTrustEnabled) {
      const discovered = resolveTrustedCollaboratorMarkerLogins(
        port,
        streams.flat(),
      ).map((login) => login.trim().toLowerCase());
      effectiveTrusted = [...new Set([...trustedMarkerLogins, ...discovered])];
    }
    closingIssueClaimState = streams.some(
      (stream) =>
        summarizeClaimValidation(stream, {
          trustedMarkerLogins: effectiveTrusted,
          forcedHandoffEnabled: claimValidation.forcedHandoffEnabled,
          isAuthorizedForcedHandoff: claimValidation.isAuthorizedForcedHandoff,
          expectedLinkedPrs: claimValidation.expectedLinkedPrs,
          prFirstCommitAt: claimValidation.prFirstCommitAt,
          staleAgeMs: claimValidation.staleAgeMs,
        }).activeClaimPresent,
    )
      ? 'present'
      : 'none';
  }
  return classifyPrLoopMembership({
    prNumber,
    closingIssueNumbers,
    closingIssueClaimState,
    prComments,
    trustedMarkerLogins: effectiveTrusted,
  }).membership;
}

/** Candidate claim-issue comment streams whose *active claim* actually
 * resolves (`summarizeClaimValidation`). Shared by
 * {@link pickResolvingClaimEvents} and {@link classifyClaimCandidateAmbiguity}
 * (#1686) so both read the identical disambiguation result instead of two
 * independently-maintained filters that could drift.
 *
 * `staleAgeMs` (#3270) is the configured `claimTiming.staleAge` window,
 * threaded into `summarizeClaimValidation` so a takeover claim inside that
 * window resolves as active instead of being silently evaluated against the
 * hardcoded 24h default. Optional (unlike the write-gate-required primitives
 * in `protocol-helpers.mts`): this helper is not itself exported, and its
 * two callers below are exported, pinned by many existing
 * `tests/advisory-convergence.test.mts` calls that predate #3270 and do not
 * care about staleness -- omitted keeps `summarizeClaimValidation`'s own 24h
 * fallback, unchanged for those calls. */
function filterResolvingClaimCandidates(
  candidates: IssueCommentPayload[][],
  trustedMarkerLogins: string[],
  staleAgeMs?: number,
): IssueCommentPayload[][] {
  return candidates.filter((comments) =>
    Boolean(
      summarizeClaimValidation(comments, { trustedMarkerLogins, staleAgeMs })
        .activeClaimPresent,
    ),
  );
}

/**
 * Resolve the linked (claim) issue's comment stream for waiver-claim
 * binding, given already-fetched candidate comment streams
 * ({@link fetchClaimEventCandidates}) and a `trustedMarkerLogins` already
 * fully resolved (including any collaborator-marker-trust fold) over ALL
 * candidates' comments. Pure -- no I/O -- so it is directly unit-testable.
 *
 * `isExplicit` mirrors `fetchClaimEventCandidates`'s own
 * `explicitIssueNumber` check: an explicit `--claim-issue` candidate is
 * returned unconditionally, no ambiguity to resolve. Otherwise, keep only
 * the candidate whose *active claim* actually resolves
 * (`summarizeClaimValidation`), mirroring how `external-check-waiver.mts`'s
 * own `selectLinkedIssueCandidate` disambiguates multiple linked issues by
 * active-claim presence rather than requiring a single closing reference.
 * Zero or multiple resolving candidates fail closed to `[]` (no waiver
 * claim can bind unambiguously), same as before #1344/#1347 -- and
 * unchanged by #1686: {@link classifyClaimCandidateAmbiguity} below is the
 * new, separate signal that lets a caller tell the "zero resolving" and
 * "multiple resolving" cases apart without touching this function's own
 * fail-closed-to-`[]` contract (pinned by
 * "pickResolvingClaimEvents: zero or multiple resolving candidates still
 * fail closed to [] (unchanged from pre-#1344/#1347 behavior)" in
 * tests/advisory-convergence.test.mts).
 */
export function pickResolvingClaimEvents(
  candidates: IssueCommentPayload[][],
  trustedMarkerLogins: string[],
  isExplicit: boolean,
  staleAgeMs?: number,
): IssueCommentPayload[] {
  if (isExplicit) {
    return candidates[0] ?? [];
  }
  const resolving = filterResolvingClaimCandidates(
    candidates,
    trustedMarkerLogins,
    staleAgeMs,
  );
  return resolving.length === 1 ? resolving[0] : [];
}

/**
 * #1686: true when two or more claim-issue candidates each independently
 * resolve an active trusted claim -- the specific disambiguation-failure
 * case {@link pickResolvingClaimEvents} already fails closed to `[]` for
 * (see its own doc comment above and the module header's path 2). Surfaced
 * as an explicit signal so the `idd-claimed` applicability gate
 * (`computeAdvisoryConvergenceVerdict`) can distinguish "this PR's closing
 * references are ambiguous between two actively-claimed issues" from the
 * ordinary "no candidate resolves at all" case, which
 * `pickResolvingClaimEvents`'s own collapsed `[]` output cannot
 * distinguish by itself. An explicit `--claim-issue` target has no
 * ambiguity to resolve -- always `false`, mirroring
 * `pickResolvingClaimEvents`'s own `isExplicit` short-circuit.
 */
export function classifyClaimCandidateAmbiguity(
  candidates: IssueCommentPayload[][],
  trustedMarkerLogins: string[],
  isExplicit: boolean,
  staleAgeMs?: number,
): boolean {
  if (isExplicit) {
    return false;
  }
  return (
    filterResolvingClaimCandidates(candidates, trustedMarkerLogins, staleAgeMs)
      .length > 1
  );
}

/**
 * #1686: true when at least one TRUSTED, unedited, syntactically valid
 * `claimed-by`
 * marker exists anywhere in `candidates`' raw comment streams -- regardless
 * of whether it currently resolves to an ACTIVE claim. A released
 * (`unclaimed-by`), superseded-without-a-qualifying-takeover, or otherwise
 * no-longer-current claim still counts: this function answers "did real IDD
 * claim activity ever happen here", not "is a claim active right now" (that
 * question is `summarizeClaimValidation(...).activeClaimPresent`, already
 * computed elsewhere).
 *
 * Note on *why* this function is needed rather than an age comparison:
 * `resolveActiveClaim` (protocol-helpers.mts) has no `now` parameter and
 * never expires a claim by elapsed time alone -- staleness there only
 * matters when a LATER claim event attempts to supersede the active one
 * (`claim.supersedes === activeClaim.claimId && isStale(...)`). A claim
 * that goes stale on a long-open PR with no subsequent takeover event stays
 * `activeClaimPresent: true` forever in this codebase; time by itself never
 * clears it. So the concrete way `activeClaimPresent` becomes `false` while
 * genuine claim history exists is an explicit release/handoff event (or a
 * disambiguation failure -- see {@link classifyClaimCandidateAmbiguity}
 * instead), not a bare age computation -- this function's own test fixtures
 * demonstrate that shape rather than asserting on elapsed time. See the
 * module header's path 4 and `AdvisoryConvergenceInputs.claimMarkerHistoryPresent`'s
 * doc comment.
 */
export function hasTrustedClaimMarkerHistory(
  candidates: IssueCommentPayload[][],
  trustedMarkerLogins: string[],
): boolean {
  const trusted = new Set(
    trustedMarkerLogins.map((login) => login.trim().toLowerCase()),
  );
  return candidates.some((candidateComments) =>
    filterTrustedClaimFamilyEvents(candidateComments, (login) =>
      trusted.has(login.trim().toLowerCase()),
    ).some(
      (event) =>
        parseClaimComment(
          event.body ?? '',
          event.createdAt ?? event.created_at ?? '',
        ) !== null,
    ),
  );
}

/**
 * Resolve all three claim-evidence fields `collectFromGitHub` forwards into
 * {@link AdvisoryConvergenceInputs} from already-fetched claim candidates and
 * resolved trust -- pure (no I/O), so it is directly unit-testable, mirroring
 * {@link filterResolvingClaimCandidates}'s existing shared-helper extraction
 * pattern. `collectFromGitHub` previously called
 * {@link pickResolvingClaimEvents}, {@link classifyClaimCandidateAmbiguity},
 * and {@link hasTrustedClaimMarkerHistory} separately and forwarded their
 * results inline; that compute-and-forward wiring is itself the #1810 gap --
 * each of the three helpers has direct unit tests, but nothing proved the
 * real call site actually threads their outputs into the verdict inputs.
 * Collapsing all three into one exported step makes the call site a trivial,
 * visually obvious delegation and gives the wiring itself a direct test.
 */
export function resolveClaimEvidence(
  candidates: IssueCommentPayload[][],
  trustedMarkerLogins: string[],
  isExplicit: boolean,
  staleAgeMs?: number,
): {
  claimEvents: IssueCommentPayload[];
  claimCandidateAmbiguous: boolean;
  claimMarkerHistoryPresent: boolean;
} {
  const claimEvents = pickResolvingClaimEvents(
    candidates,
    trustedMarkerLogins,
    isExplicit,
    staleAgeMs,
  );
  // #1686: ambiguity is a distinct signal from `claimEvents` above --
  // `pickResolvingClaimEvents` deliberately collapses BOTH "zero candidates
  // resolve" and "two or more candidates resolve" to `[]` (see its own doc
  // comment), so this must be computed separately over the same
  // `candidates`/`trustedMarkerLogins` inputs rather than re-derived from the
  // already-collapsed `claimEvents`.
  const claimCandidateAmbiguous = classifyClaimCandidateAmbiguity(
    candidates,
    trustedMarkerLogins,
    isExplicit,
    staleAgeMs,
  );
  // #1686: true when ANY candidate claim issue ever carried a trusted,
  // syntactically valid `claimed-by` marker -- computed over the union of
  // every candidate's RAW comment stream (`candidates`, not the
  // resolved-and-possibly-emptied `claimEvents`), so a stale, released, or
  // otherwise no-longer-active claim still counts as genuine IDD claim
  // history. See `hasTrustedClaimMarkerHistory`'s doc comment for the full
  // rationale and the module header's path 4.
  const claimMarkerHistoryPresent = hasTrustedClaimMarkerHistory(
    candidates,
    trustedMarkerLogins,
  );
  return { claimEvents, claimCandidateAmbiguous, claimMarkerHistoryPresent };
}

/**
 * Candidate collaborator-marker-trust logins: comment authors whose comment
 * matches a recognized operational-marker prefix (claim, waiver,
 * forced-handoff, etc. -- `operationalMarkerPrefix`), permission-checked
 * and kept only when Write/Maintain/Admin. Mirrors
 * `pre-merge-readiness.mts`'s function of the same name exactly. The
 * `collectFromGitHub` call site passes the UNION of PR comments and the
 * resolved claim issue's own comments (matching `pre-merge-readiness.mts`'s
 * `[...comments, ...claimComments]` union) -- PR comments alone are not
 * enough, since forced-handoff and claim markers are always posted to the
 * claim issue, never the PR (see `forced-handoff-marker.mts`). Only called
 * when `markerTrust.allowCollaboratorMarkers` / `IDD_TRUST_COLLABORATOR_MARKERS`
 * is enabled -- a no-op repository never pays for these lookups.
 */
function resolveTrustedCollaboratorMarkerLogins(
  port: ProviderPort,
  commentLikeEvents: IssueCommentPayload[],
): string[] {
  const markerAuthors = [
    ...new Set(
      commentLikeEvents
        .filter(
          (comment) => operationalMarkerPrefix(comment.body ?? '') !== null,
        )
        .map((comment) => comment.author?.login ?? comment.user?.login ?? '')
        .filter(Boolean),
    ),
  ];

  return markerAuthors.filter((login) => {
    const result = retryTransientGhFailure(() =>
      port.getCollaboratorPermission(login),
    );
    const permission = result.outcome === 'found' ? result.permission : '';
    return (
      permission === 'admin' ||
      permission === 'maintain' ||
      permission === 'write'
    );
  });
}

/**
 * Map a `ProviderPort.listWorkItemComments` result back onto the REST
 * `issues/{n}/comments` shape this file's `resolveTrustedCollaboratorMarkerLogins`
 * (and `inputs.comments`, consumed by `summarizeDispositionEvidenceForGate`)
 * already expect -- mirrors `pre-merge-readiness.mts`'s own shim of the same
 * name for the identical reason (keeps every downstream consumer
 * byte-identical instead of reshaping it for the port's flat `authorLogin`
 * field).
 */
function toIssueCommentPayload(comment: ProviderComment): IssueCommentPayload {
  return {
    id: comment.id,
    body: comment.body,
    author: { login: comment.authorLogin },
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
    // #3246: passthrough only -- `undefined` for every caller that did not
    // request `includeEditState` from the port.
    lastEditedAt: comment.lastEditedAt,
  };
}

/** #1906: fetch the PR's own author `login`/`__typename` via
 * {@link ProviderPort.getChangeRequestAuthor} -- the REST-shaped `pr view
 * --json author` fetch in `collectFromGitHub` only returns `login`, no type
 * discriminator. Deliberately its own minimal round trip rather than folded
 * into `fetchReviewThreads` below or `fetchReviewsAndHeadCommit`
 * (review-clause.mts): both of those are narrowly-scoped Copilot-review
 * evidence collectors, the latter shared verbatim with
 * `rerun-advisory-convergence.mts`, and widening either with an unrelated
 * PR-author field would blur that scope for no shared benefit. Called by
 * `collectFromGitHub` only when the opt-in `exemptBotAuthoredPrs` policy
 * is enabled (see the call site), so a repository that never sets the
 * flag never pays for this extra request. */
function fetchPrAuthor(
  port: ProviderPort,
  prNumber: number,
): GhAuthorPayload | null {
  const author = retryTransientGhFailure(() =>
    port.getChangeRequestAuthor(prNumber),
  );
  return author ? { login: author.login, __typename: author.typename } : null;
}

/** Map a `ProviderPort.listChangeRequestReviewThreadsWithAuthorType` node
 * back onto this file's own `ReviewThreadPayload` shape (the
 * `{comments: {pageInfo, nodes}}` wrapper `classifyCopilotAuthoredThreadIds`
 * / `classifyThreadIdsForReview` / `summarizeDispositionEvidenceForGate`
 * already expect and are directly tested against) -- same shim strategy as
 * {@link toIssueCommentPayload}. `pageInfo.hasNextPage` is always `false`:
 * the port's `fetchReviewThreadsGeneric` already fully paginates every
 * thread's comments before returning. Each comment's own `id` and
 * `lastEditedAt` (#3269) are threaded through too -- `id` lets
 * `selectAdvisoryThreadCommentIdsEditedAfterDisposition` name a candidate
 * comment for the bounded `userContentEdits` fetch, and `lastEditedAt`
 * (already returned by the port since #3246, but never mapped into this
 * shape until #3269) is what `effectiveThreadCommentActivityAt` reads to
 * tell a genuinely unedited comment from an edited one at all. */
function toReviewThreadPayload(
  node: ProviderReviewThreadWithAuthorType,
): ReviewThreadPayload {
  const resolvedByLogin =
    typeof node.resolvedByLogin === 'string' ? node.resolvedByLogin.trim() : '';
  return {
    id: node.id,
    isResolved: node.isResolved,
    resolvedBy: resolvedByLogin ? { login: resolvedByLogin } : null,
    comments: {
      pageInfo: { hasNextPage: false },
      nodes: node.comments.map((comment) => ({
        id: comment.id,
        body: comment.body,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
        author: {
          login: comment.authorLogin,
          __typename: comment.authorTypename,
        },
        pullRequestReview: { id: comment.pullRequestReviewId },
        lastEditedAt: comment.lastEditedAt,
      })),
    },
  };
}

function fetchReviewThreads(
  port: ProviderPort,
  prNumber: number,
): ReviewThreadPayload[] {
  return port
    .listChangeRequestReviewThreadsWithAuthorType(prNumber)
    .map(toReviewThreadPayload);
}

/** Fields the next-action catalog reads. Omits `nextActions` itself so
 * {@link formatAssertNextActions} can recompute from a spread-mutated
 * verdict without trusting a stale copy. */
type NextActionVerdictSource = Pick<
  AdvisoryConvergenceVerdict,
  | 'ready'
  | 'prNumber'
  | 'prHeadSha'
  | 'primaryBotLogin'
  | 'applicability'
  | 'review'
  | 'threads'
  | 'deadline'
  | 'waiver'
  | 'sameHeadReroll'
  | 'terminal'
  | 'lowRiskTier'
>;

type NextActionRenderingOptions = Pick<
  AdvisoryConvergenceOptions,
  'triageRecord'
>;

function dispositionTriagePointerFlags(
  triageRecord: NextActionRenderingOptions['triageRecord'],
): string {
  return triageRecord === 'record' || triageRecord === 'enforce'
    ? ' --tier <tier> --urgency <urgency>'
    : '';
}

function dispositionTriagePointerBody(
  triageRecord: NextActionRenderingOptions['triageRecord'],
): string {
  return triageRecord === 'enforce' ? '"<reply-body>"' : '"**Accepted** — …"';
}

function dispositionTriagePointerGuidance(
  triageRecord: NextActionRenderingOptions['triageRecord'],
  pr: number,
): string {
  if (triageRecord !== 'record' && triageRecord !== 'enforce') {
    return '';
  }

  const selectionGuidance =
    ' Choose --tier from low, medium, or high and --urgency from very-low, low, medium, or high; replace both placeholders with the values selected for the finding.';
  if (triageRecord !== 'enforce') {
    return selectionGuidance;
  }

  return `${selectionGuidance} For enforce, first run node scripts/resolve-review-thread.mjs --pr ${pr} --tier <tier> --urgency <urgency> (with any applicable E5 flags) to read the verdict without posting. If it reports defer, use the E5 **Rejected** deferred-follow-up reply; add --override "<reason>" to an Accepted reply only when justified and the fresh verdict is still defer.`;
}

/**
 * Structured next-action catalog for a non-ready verdict (#2143).
 * Derived from structured verdict fields, never from parsing `reasons[]`.
 * Empty when `ready` is true. Script-authored English; not LLM prose.
 * Shared by the stdout JSON field and the stderr formatter so the two
 * channels cannot disagree.
 */
export function collectAssertNextActions(
  verdict: NextActionVerdictSource,
  options: NextActionRenderingOptions = {},
): AdvisoryConvergenceNextAction[] {
  if (verdict.ready) {
    return [];
  }
  const pr = verdict.prNumber;
  const sha = verdict.prHeadSha;
  const bot = verdict.primaryBotLogin || 'copilot';
  const T = ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN;
  const triagePointerFlags = dispositionTriagePointerFlags(
    options.triageRecord,
  );
  const triagePointerGuidance = dispositionTriagePointerGuidance(
    options.triageRecord,
    pr,
  );
  const items: AdvisoryConvergenceNextAction[] = [];

  if (verdict.applicability.status === 'indeterminate') {
    const waiverReady =
      (verdict.deadline.passed ||
        verdict.terminal.state === 'COPILOT_UNAVAILABLE') &&
      verdict.waiver.mode === 'maintainer-authorized';
    const pointer = `node scripts/advisory-convergence.mjs --pr ${pr} --assert`;
    items.push({
      token: T.INDETERMINATE_APPLICABILITY,
      summary: waiverReady
        ? `Applicability is indeterminate (${verdict.applicability.reason}). Repair the claim linkage (claimed-by branch vs PR head) or post a maintainer external-check waiver for selector "${verdict.waiver.checkSelector}" on HEAD ${sha}, then: ${pointer}`
        : `Applicability is indeterminate (${verdict.applicability.reason}). Repair the claim linkage (claimed-by branch vs PR head), then: ${pointer}`,
      pointer,
    });
  }

  // #5507: a pull request the no-review waiver applies to needs no review
  // request, so this item is dropped. The else-if below is limited to a found
  // review, so the waived case cannot fall through to REQUEST_RE_REVIEW.
  const lowRiskNoReviewWaiver = isLowRiskNoReviewWaiver({
    reviewFound: verdict.review.found,
    primaryBotLogin: verdict.primaryBotLogin,
    lowRiskTier: verdict.lowRiskTier,
  });
  if (!verdict.review.found && !lowRiskNoReviewWaiver) {
    items.push({
      token: T.REQUEST_REVIEW,
      summary:
        `${bot} has not reviewed this PR. Request a review (E14) and post an advisory-wait marker only after registration evidence ` +
        `(snapshot the matching review_requested event and request node before mutation; require a newer event after the current HEAD commit or a fresh node absent from that snapshot). Exit status is not evidence:`,
      pointer: [
        `E14 REQUEST_NEEDED: follow the profile-selected guarded registration procedure in docs/idd-advisory-wait-shell-fallback.md#registration-proven-review-request`,
        `It must snapshot the matching event and request node before any mutation, perform the account-typed fallback, revalidate the claim and HEAD, and post the advisory-wait marker only after status 0 evidence. Do not run separate add-reviewer or REST commands before entering E14.`,
      ].join('\n'),
    });
  } else if (verdict.review.found && !verdict.review.matchesHead) {
    const pointer = `node scripts/advisory-wait-state.mjs --pr ${pr} --claim-id <claim-id> --agent-id <agent-id> --trusted-marker-logins "<trusted-login-1>,<trusted-login-2>"`;
    const rerun = `node scripts/rerun-advisory-convergence.mjs --pr ${pr}`;
    items.push({
      token: T.REQUEST_RE_REVIEW,
      summary:
        `Latest ${bot} review covers ${verdict.review.commitId || '<unknown>'}, not HEAD ${sha}. ` +
        `Run ${pointer}, then follow the row for its outcome in the "Caller mapping" table of idd-advisory-wait.instructions.md. D4, E14 and F2 read outcome; F3 reads f3Outcome when helper output is valid. ` +
        'RECOVERY_NEEDED never means a new request (E14: post the AW3-R recovery marker and poll; D4: exit CI-wait to E1). ' +
        'D4: SATISFIED with lastCopilotCommit equal to the head means rerun idd-advisory-convergence. For D4, E14 and F2, an elapsed-window SATISFIED first consults staleRequestRecovery (AW3-S): not-applicable or a completed attempt then follows the caller mapping, and cap-exhausted routes as CAP_EXHAUSTED. ' +
        `Once the review of the current HEAD has landed (this item then goes away, so re-read advisory-wait-state) and the check is still red, run ${rerun} --apply, or ${rerun} --refresh-latest --apply when its hold notice names that command, or stop for a maintainer when its hold notice says so.`,
      pointer,
    });
  }

  const itemCount = verdict.review.itemCount;
  // #4306: the generic reply-and-resolve command is the wrong step for a
  // thread that holds a pending decision, so the action names the pending
  // threads to skip. The list is PR-wide on purpose: the command takes any
  // comment id, and `review.itemCount` covers only the latest review, so no
  // count of pending threads is compared against it.
  const pendingThreadIds = verdict.threads.pendingDecisionIds;
  const resolvedPendingThreadIds =
    verdict.threads.resolvedPendingDecisionIds ?? [];
  if (
    verdict.review.matchesHead &&
    typeof itemCount === 'number' &&
    itemCount > 0
  ) {
    const pointerBody = dispositionTriagePointerBody(options.triageRecord);
    const pointer = `node scripts/resolve-review-thread.mjs --pr ${pr} --comment-id <id> --body ${pointerBody} --claim-issue <n> --claim-id <id>${triagePointerFlags} --apply`;
    const reopenPending =
      resolvedPendingThreadIds.length > 0
        ? ` A pending-decision thread that was already resolved (${resolvedPendingThreadIds.join(', ')}) must be reopened (GraphQL unresolveReviewThread).`
        : '';
    const skipPending =
      pendingThreadIds.length > 0
        ? ` Do not run it on a pending-decision thread (${pendingThreadIds.join(', ')}); those stay open until the maintainer decides.${reopenPending}`
        : '';
    items.push({
      token: T.DISPOSITION_POSTED_ITEMS,
      summary: `Latest ${bot} review on HEAD has ${itemCount} posted item(s). Disposition each thread (E6/E13): ${pointer}${triagePointerGuidance}${skipPending}`,
      pointer,
    });
  }

  if (verdict.threads.blockingCount > 0) {
    const ids =
      verdict.threads.blockingIds.join(', ') || '(see threads.blockingIds)';
    const pointer = 'resolve-review-thread (E6/E13)';
    // #4306: a pending-decision thread is not answered with `**Accepted**`;
    // that reply is how the open question got counted as settled. The sentence
    // for the other threads is unchanged when no thread is pending.
    const pendingIds = new Set(verdict.threads.pendingDecisionIds);
    const undecidedIds = verdict.threads.blockingIds.filter(
      (id) => !pendingIds.has(id),
    );
    const pendingSentence =
      pendingIds.size > 0
        ? `${pendingIds.size} of them (${[...pendingIds].join(', ')}) hold a pending decision: keep the hold and wait for the maintainer, and do not answer with **Accepted**.`
        : '';
    // Q1 (#5546): a resolved pending thread whose resolver is not trusted
    // needs a reopen; the sentence and the header below change only then.
    const reopenSentence =
      resolvedPendingThreadIds.length > 0
        ? `${resolvedPendingThreadIds.length === 1 ? 'The thread' : 'These threads'} already resolved (${resolvedPendingThreadIds.join(', ')}) ${resolvedPendingThreadIds.length === 1 ? 'was' : 'were'} not confirmed as resolved by a maintainer or trusted marker login, so reopen ${resolvedPendingThreadIds.length === 1 ? 'it' : 'them'} (GraphQL unresolveReviewThread) and keep the hold.`
        : '';
    const threadsHeader =
      resolvedPendingThreadIds.length > 0
        ? `${verdict.threads.blockingCount} Copilot thread(s) block Clause 2: unresolved without a valid disposition, or holding a pending decision that an untrusted account resolved (${ids}).`
        : `${verdict.threads.blockingCount} Copilot thread(s) are unresolved and lack a valid disposition (${ids}).`;
    const replySentence =
      pendingIds.size === 0 || undecidedIds.length > 0
        ? `Reply with a stamped **Accepted**/**Rejected** and resolve via ${pointer}${pendingIds.size > 0 ? ` (${undecidedIds.join(', ')})` : ''}.`
        : '';
    items.push({
      token: T.DISPOSITION_THREADS,
      summary: [threadsHeader, replySentence, pendingSentence, reopenSentence]
        .filter(Boolean)
        .join(' '),
      pointer,
    });
  }

  // #3258: reuses the existing ACK_SUPPRESSED token (no new schema-enum /
  // pinned-token-list entry) for the sibling "unrecognized body shape"
  // fail-closed case -- both point at the same recovery action (read the
  // body, post a trusted review-ack), so a shape-naming summary is enough
  // to satisfy "the review-ack next action names the unrecognized shape"
  // without a second token. `!verdict.review.satisfied` avoids firing this
  // once a review-ack has already cleared the review (`bodyShape` would
  // then no longer be the reason `ready` is false, if it is false at all).
  const unrecognizedBodyNeedsAck =
    bot === DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN &&
    verdict.review.bodyShape === 'unrecognized' &&
    !verdict.review.satisfied;
  // The decline is named separately. It is a terminal decline for this head,
  // so the summary says so, and the same review-ack route covers it.
  const copilotDeclineNeedsAck =
    bot === DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN &&
    verdict.review.bodyShape === 'decline-no-reviewable-files' &&
    !verdict.review.satisfied;
  // #4007 (#3942): a suppressed item that names a file or line needs its own
  // stamped disposition reply, and a review-ack does not cover it. The
  // stamped item comes first so the stderr `::notice::` leads with it.
  const { citedCount, citationFreeCount, citedDispositionsSatisfied } =
    verdict.review.suppressedCitation;
  if (citedCount > 0 && !citedDispositionsSatisfied) {
    const pointer = `node scripts/resolve-review-thread.mjs --pr ${pr} --review-id <review-id> --item-title "<item-title>" --body "<reply-body>" --claim-issue <claim-issue> --claim-id <claim-id>${triagePointerFlags} --apply`;
    // --review-id takes the numeric REST id; the verdict carries the GraphQL
    // node id, so the summary gives the lookup that maps one to the other.
    const reviewNodeId = verdict.review.reviewId ?? '<review-node-id>';
    const summary = `Latest ${bot} review reports ${citedCount} suppressed comment(s) that name a file or line. Each needs a stamped disposition reply (#3942): a trusted, unedited PR comment posted after the review. Its body carries <!-- {markerPrefix}-review-reply --> (markerPrefix from .github/idd/config.json) and opens with **Accepted**, with **Rejected** naming the file or line as evidence, or with the recorded deferral **Rejected** — deferred to follow-up issue #<n> (<clause>): <reason>. A review-ack does not cover these. A cited item outside a Previously missed section (a legacy Suppressed comments body has none) has no helper path: report it to the operator and do not answer it with a direct PR comment. The <review-id> is the numeric REST id of review ${reviewNodeId}; find it with gh api repos/<owner>/<repo>/pulls/${pr}/reviews --paginate --jq '.[] | select(.node_id == "${reviewNodeId}") | .id'. Post it with: ${pointer}${triagePointerGuidance}`;
    items.push({
      token: T.STAMPED_DISPOSITION_SUPPRESSED,
      summary,
      pointer,
    });
  }

  // A review-ack covers only the citation-free items, and only while no valid
  // ack exists yet. It is the same condition as `suppressedClauseSatisfied`.
  const citationFreeNeedsAck =
    citationFreeCount > 0 && !verdict.review.suppressedCitation.reviewAckValid;
  if (
    citationFreeNeedsAck ||
    unrecognizedBodyNeedsAck ||
    copilotDeclineNeedsAck
  ) {
    const pointer = `node scripts/post-idd-marker.mjs --type review-ack --target pr ${pr} --agent-id <id> --head-sha ${sha} --timestamp <ISO8601> --apply`;
    const summary = citationFreeNeedsAck
      ? citedCount === 0
        ? `Latest ${bot} review reports ${verdict.review.suppressedCount} suppressed comment(s). After reading the review body, post a trusted review-ack if they are handled: ${pointer}`
        : `Latest ${bot} review reports ${citationFreeCount} citation-free suppressed comment(s). After reading the review body, post a trusted review-ack if they are handled: ${pointer}`
      : copilotDeclineNeedsAck
        ? `Latest ${bot} review on current HEAD is Copilot's "wasn't able to review any files" decline (bodyShape: decline-no-reviewable-files), a terminal decline for this head rather than a review. After reading the review body, post a trusted review-ack if it is handled: ${pointer}`
        : `Latest ${bot} review on current HEAD has an unrecognized body shape (bodyShape: unrecognized). After reading the review body, post a trusted review-ack if it is handled: ${pointer}`;
    items.push({ token: T.ACK_SUPPRESSED, summary, pointer });
  }

  if (verdict.terminal.state === 'COPILOT_UNAVAILABLE') {
    if (verdict.waiver.mode === 'maintainer-authorized') {
      const pointer = `node scripts/rerun-advisory-convergence.mjs --pr ${pr}`;
      items.push({
        token: T.WAIVER_TERMINAL,
        summary: `Copilot is terminally unavailable. Post a maintainer external-check waiver for selector "${verdict.waiver.checkSelector}" on HEAD ${sha} (idd-pre-merge F2 / external-check-waiver), then: ${pointer}`,
        pointer,
      });
    } else {
      const pointer = 'Hold for a maintainer; do not auto-merge.';
      items.push({
        token: T.HOLD_TERMINAL,
        summary: `Copilot is terminally unavailable and waivers are not enabled (mode "${verdict.waiver.mode}"). ${pointer}`,
        pointer,
      });
    }
  } else if (verdict.deadline.passed) {
    if (verdict.waiver.mode === 'maintainer-authorized') {
      const pointer = `Post a maintainer external-check waiver for selector "${verdict.waiver.checkSelector}" on HEAD ${sha}, then rerun the required check.`;
      items.push({
        token: T.WAIVER_DEADLINE,
        summary: `Convergence deadline (${verdict.deadline.minutes}m) has passed. ${pointer}`,
        pointer,
      });
    } else {
      const pointer = 'Hold for a maintainer.';
      items.push({
        token: T.HOLD_DEADLINE,
        summary: `Convergence deadline (${verdict.deadline.minutes}m) has passed and waivers are not enabled (mode "${verdict.waiver.mode}"). ${pointer}`,
        pointer,
      });
    }
  }

  if (verdict.sameHeadReroll.requestable) {
    const pointer = `node scripts/rerun-advisory-convergence.mjs --pr ${pr}`;
    items.push({
      token: T.SAME_HEAD_REROLL,
      summary: `Same-HEAD reroll is still requestable. Diagnose and rerun one instance at a time: ${pointer}`,
      pointer,
    });
  }

  if (items.length === 0) {
    const pointer = `node scripts/advisory-convergence.mjs --pr ${pr} --assert`;
    items.push({
      token: T.REREAD_VERDICT,
      summary: `Re-read the JSON verdict on stdout and follow idd-advisory-wait.instructions.md / idd-pre-merge.instructions.md F2. Then: ${pointer}`,
      pointer,
    });
  }

  return items;
}

/**
 * Lines printed under the stamped-disposition next action (#4063). The flag
 * lines refine the pointer and exist only here. The last line repeats the
 * summary's no-helper-path rule for text readers. The structured `summary`
 * stays one line by contract, so the rule must also live in it.
 */
const STAMPED_DISPOSITION_GUIDANCE: readonly string[] = [
  'For a PR with no linked issue, replace --claim-issue <claim-issue> --claim-id <claim-id> with --claimless (#2616).',
  'For a cited title that repeats within one review, add --item-index <n> immediately before --apply.',
  'A cited item outside a Previously missed section has no helper path: report it to the operator and do not answer it with a direct PR comment.',
];

/**
 * Compact next-action guidance for a non-ready `--assert` verdict (#2142).
 * Formats {@link collectAssertNextActions}; does not read
 * `verdict.nextActions`, so a spread-mutated verdict stays consistent
 * with its own fields. Empty when `ready` is true.
 */
export function formatAssertNextActions(
  verdict: NextActionVerdictSource,
  options: NextActionRenderingOptions = {},
): string {
  const items = collectAssertNextActions(verdict, options);
  if (items.length === 0) {
    return '';
  }
  const lines: string[] = [
    'Next action (idd-advisory-convergence --assert failed):',
  ];
  for (const item of items) {
    lines.push(`- ${item.summary}`);
    if (item.pointer.includes('\n')) {
      for (const extra of item.pointer.split('\n')) {
        lines.push(`  ${extra}`);
      }
    }
    // #4063: the flag guidance is text-only, so the structured summary stays
    // one line. It follows the pointer's line, which ends with the pointer.
    if (
      item.token ===
      ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.STAMPED_DISPOSITION_SUPPRESSED
    ) {
      for (const guidance of STAMPED_DISPOSITION_GUIDANCE) {
        lines.push(`  ${guidance}`);
      }
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Write next-action guidance (stderr, first) then the JSON verdict (stdout).
 * Guidance is emitted only when `emitGuidance` is true (the `--assert`
 * failure path). Report-only runs keep stdout JSON and a silent stderr. */
export function writeAdvisoryConvergenceCliOutput(
  verdict: AdvisoryConvergenceVerdict,
  options: {
    emitGuidance?: boolean;
    triageRecord?: AdvisoryConvergenceOptions['triageRecord'];
    stdout?: { write: (chunk: string) => void };
    stderr?: { write: (chunk: string) => void };
    env?: NodeJS.ProcessEnv;
  } = {},
): void {
  const stdout = options.stdout ?? process.stdout;
  const stderr = options.stderr ?? process.stderr;
  const env = options.env ?? process.env;
  if (options.emitGuidance && !verdict.ready) {
    const next = formatAssertNextActions(verdict, {
      triageRecord: options.triageRecord,
    });
    if (next) {
      stderr.write(next);
      if (env.GITHUB_ACTIONS === 'true') {
        const summary = next
          .split('\n')
          .find((line) => line.startsWith('- '))
          ?.replace(/^- /, '');
        if (summary) {
          stderr.write(`::notice::${summary}\n`);
        }
      }
    }
  }
  stdout.write(`${JSON.stringify(verdict, null, 2)}\n`);
}

// CLI: emit the verdict as JSON and set the exit code when invoked directly.
// Guarded behind `import.meta.main` so importing this module (for unit
// tests) never parses process.argv, prints usage, or makes a `gh` call.
if (import.meta.main) {
  // #3344: call main() directly when the envelope is disabled so a
  // non-zero --assert verdict still exits with the same code and the
  // same stdout JSON. The CLI body was inline before this migration, so
  // an uncaught usage throw gains one `at main` frame when the envelope
  // is unset -- the same residual #3342 documented for extracted bodies.
  if (isHelperErrorEnvelopeEnabled()) {
    runHelperCli('advisory-convergence', main);
  } else {
    applyHelperCliOutcomeWhenDisabled(main());
  }
}

function main(): HelperCliResult {
  const { pollIntervalMs, maxWaitMs } = readCopilotReviewPollPolicy();
  const { verdict, exitCode, help, nowFlagError, triageRecord } =
    runAdvisoryConvergenceWithPoll(process.argv.slice(2), defaultDeps, {
      pollIntervalMs,
      maxWaitMs,
    });
  if (nowFlagError) {
    // #3541: a clean one-line usage error, never an uncaught throw --
    // deliberately printed instead of the (null) verdict. Returned as a
    // classified `usage` outcome (Codex review, PR #3551) rather than the
    // bare `exitCode` number below -- `normalizeOutcome`
    // (helper-cli-runner.mts) classifies a plain number as `kind: 'gate'`
    // whenever `IDD_HELPER_ERROR_ENVELOPE=1`, which would misreport this
    // argument mistake as a genuine convergence failure to a caller that
    // distinguishes the two (and might retry a `usage` error indefinitely).
    process.stderr.write(`${nowFlagError}\n`);
    return { exitCode, kind: 'usage', message: nowFlagError, httpStatus: null };
  }
  if (help) {
    printHelp();
  } else if (verdict) {
    writeAdvisoryConvergenceCliOutput(verdict, {
      emitGuidance: exitCode !== 0,
      triageRecord,
    });
  }
  return exitCode;
}
