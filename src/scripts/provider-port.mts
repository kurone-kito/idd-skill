// idd-generated-from: src/scripts/provider-port.mts
//
// The scripts/provider-port.mjs copy is generated from the .mts source
// named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.
//
// Provider port (#2266): the actual operation surface a domain helper
// (discovery, claim, resume, roadmap-audit, permission flows) calls instead
// of invoking `gh` or a GitHub endpoint directly. Builds on the vocabulary
// `provider-contract.mts` (#2265) already names (capability groups, error
// categories) without changing that module. This file is pure types --
// the `ProviderPort` interface and its method-shape types -- no
// `gh`/network/subprocess code lives here. The GitHub implementation is
// `provider-adapter-github.mts`; the in-memory test implementation is
// `provider-adapter-fake.mts`.
//
// A method exists per today's DISTINCT existing call shape, not per
// "logical operation" -- two existing call sites that answer a similar
// question with different queries, pagination, or failure semantics get
// two separate methods, never one shared method with a flag. Unifying
// call shapes is a follow-up concern; this migration only moves transport.
//
// Sync by design, no blanket Promise-ification: every existing `gh`
// invocation this port replaces is `execFileSync`-backed and synchronous,
// and several consumers call into sync-only call chains a Promise-returning
// method cannot satisfy -- e.g. `collaborator-permission.mts`'s
// `resolveTrustedCollaboratorMarkerLogins` calls the permission lookup
// inside a synchronous `Array.filter()` callback, which structurally
// cannot `await`. An async variant is added additively, not retrofitted
// onto the sync methods, where a real consumer genuinely needs one --
// `discover-roadmap-graph.mts`'s bounded-concurrency traversal (step 12,
// `mapPool`-driven) does: its issue/sub-issue loaders run several `gh`
// subprocesses in flight at once via the non-blocking `ghTextAsync`, which
// the synchronous `execFileSync`-backed methods above cannot express
// (they would serialize the fan-out). The `*Async` methods below are that
// addition -- traversal-only, not a general async surface.

import type {
  ProviderCapabilityDeclaration,
  ProviderError,
  ProviderRepositoryLocator,
} from './provider-contract.mts';

/**
 * Provider-neutral work item (GitHub issue) shape, full object. `labels`,
 * `url`, `htmlUrl`, `milestone`, `user`, `authorAssociation`, `createdAt`,
 * and `updatedAt` are raw/untransformed passthroughs of the underlying REST
 * fields (a domain helper does its own shape normalization, e.g.
 * `discover-orphan-filter.mts`'s `normalizeLabels` or
 * `claim-approval-gate.mts`'s `normalizeIssue`) -- `user` stays the raw
 * `{login}`-shaped object rather than a flattened login string, so a
 * consumer that needs the pre-migration snake_case shape (e.g. to feed an
 * existing `user.login` reader unchanged) can remap it back verbatim. All
 * optional because {@link ProviderPort.getWorkItem}'s original single-issue
 * consumer (`discover-viability-gate.mts`) never reads them.
 */
export interface ProviderWorkItem {
  number: number;
  title: string;
  body: string;
  state: string;
  labels?: unknown;
  url?: string;
  htmlUrl?: string;
  milestone?: unknown;
  user?: unknown;
  authorAssociation?: string;
  createdAt?: string;
  updatedAt?: string;
}

/** One issue-comments-API comment (issue or PR -- same endpoint on GitHub).
 * `updatedAt` (#2267) is additive: REST returns it on every response
 * regardless of field selection, so surfacing it widens this existing
 * shared shape rather than adding a competing method -- every #2266
 * consumer that ignores it is unaffected. `review-activity-snapshot.mts`
 * and `pre-merge-readiness.mts`'s disposition-evidence comment
 * normalization need it for their most-recent-activity computation.
 * `nodeId` (#2754) is additive too, and OPTIONAL unlike `updatedAt`: the
 * real adapter always populates it (REST also returns `node_id` on every
 * comment response), but it stays optional on the type itself so the many
 * existing test fixtures that construct a `ProviderComment` literal
 * without it keep compiling unchanged. `post-idd-marker.mts`'s
 * hide-at-post-time step is the one consumer that needs it, to pass a
 * candidate comment's GraphQL node id to
 * `minimize-superseded-markers.mts`'s `minimizeComment` mutation.
 *
 * `lastEditedAt` (#3246) is GraphQL `IssueComment.lastEditedAt`, a
 * genuinely separate signal from `updatedAt`: GitHub's `minimizeComment`
 * mutation (IDD's own hide-on-supersede sweeps call it) advances
 * `updatedAt` while leaving `lastEditedAt` `null`, so `updatedAt` can
 * never substitute for it (kurone-kito/idd-skill#3173). Three-state
 * contract, matching `authoring-owner-provenance.mts`'s
 * `inspectLastEditedAt`: an explicit `null` means the comment was never
 * body-edited, a parseable ISO timestamp means it was, and `undefined`
 * means the caller never asked {@link ProviderPort.listWorkItemComments}
 * (or {@link ProviderPort.listWorkItemCommentsWithRetryAsync}) to resolve
 * it. REST alone cannot answer this, so the opt-in reads a paginated
 * GraphQL `comments` connection that selects the field itself (#3590)
 * instead of paying a separate enrichment round trip. */
export interface ProviderComment {
  id: number;
  body: string;
  createdAt: string;
  updatedAt: string;
  authorLogin: string;
  nodeId?: string;
  lastEditedAt?: string | null;
}

/** One GraphQL `Issue.userContentEdits` node -- see
 * {@link ProviderPort.getWorkItemUserContentEdits}. */
export interface ProviderUserContentEdit {
  editedAt: string;
  /** `null` for a deleted/ghost editor account. */
  editorLogin: string | null;
}

/** Result of {@link ProviderPort.postWorkItemComment}. */
export interface ProviderPostedComment {
  id: number;
  htmlUrl: string;
}

/** One raw issue-timeline event, GitHub-shaped (event type + fields vary). */
export type ProviderTimelineEvent = Record<string, unknown>;

/**
 * Result of {@link ProviderPort.getWorkItemForTraversalAsync}. `item` is the
 * raw REST issue payload, untyped -- `discover-roadmap-graph.mts`'s own
 * `normalizeIssue` reads fields (`pull_request`, `sub_issues_summary`) no
 * other port method's normalized shape carries, so remapping onto
 * {@link ProviderWorkItem} the way every synchronous method's caller does is
 * not possible here; this is a raw passthrough by necessity, matching
 * {@link ProviderTimelineEvent} and `listReviews`'s existing raw-`unknown`
 * precedent.
 */
export type ProviderTraversalIssueLookup =
  | { outcome: 'found'; item: unknown }
  | { outcome: 'not-found' }
  | { outcome: 'inaccessible' };

export type ProviderCollaboratorPermissionResult =
  | { outcome: 'found'; permission: string; roleName: string }
  | { outcome: 'not-collaborator' }
  | {
      outcome: 'error';
      error: ProviderError;
      /**
       * The raw HTTP status `deriveGhHttpStatus` derived (`null` when it
       * could not be determined), alongside the classified `error` above --
       * `claim-approval-gate.mts`'s `resolveCollaboratorPermission`
       * reconstructs its own pre-migration `permission lookup failed: ${n}`
       * message from this number (with its own `?? 0` sentinel), which
       * `error.message`'s free-text wording cannot losslessly round-trip.
       */
      httpStatus: number | null;
    };

/** One `CONNECTED_EVENT`/`DISCONNECTED_EVENT` timeline node, GitHub-shaped. */
export type ProviderConnectedPrEvent = Record<string, unknown>;

/**
 * One page of `closedByPullRequestsReferences`. `number` and `repository`
 * (`owner/repo`, from `nameWithOwner`) are optional so existing fixtures
 * that carry only `state` still typecheck; a reader that needs them treats
 * an absent value as a failed lookup (#3871).
 */
export interface ProviderClosingPullRequestsPage {
  nodes: { state?: string; number?: number; repository?: string }[];
  hasNextPage: boolean;
  endCursor: string | null;
}

export interface ProviderChangeRequestSummary {
  number: number;
  title: string;
  body: string;
  url: string;
}

export interface ProviderChangeRequestState {
  mergeable: string;
  mergeStateStatus: string;
}

/** A change request's terminal-state evidence (`state`, `mergedAt`,
 * `headRefOid`) -- what `idd-merge-execute.mts` reads back after a failed
 * merge command to tell "merged server-side" from "did not happen". */
export interface ProviderChangeRequestOutcome {
  /** The provider's state word, upper-cased (`OPEN`, `CLOSED`, `MERGED`). */
  state: string;
  /** ISO timestamp of the merge, or `null` when it has not been merged. */
  mergedAt: string | null;
  /** Head commit SHA, or `''` when the provider returned none. */
  headRefOid: string;
}

export interface ProviderRequiredCheck {
  name: string;
  state: string;
  completedAt: string | null;
}

/** Required-check rows plus the provider's explicit no-required-checks signal. */
export interface ProviderRequiredChecksSummary {
  checks: ProviderRequiredCheck[];
  noRequiredChecksConfigured: boolean;
}

// --- #2267: change-request/review/check/merge extension. -----------------
//
// The types and methods below extend this same surface for the broader
// migration named in #2267's own doc comment on `ProviderPort` above. Each
// method exists for one call shape already live in one of the nine named
// PR-facing helpers (`advisory-convergence.mts`, `advisory-wait-state.mts`,
// `review-activity-snapshot.mts`, `resolve-review-thread.mts`,
// `ci-wait-policy.mts`/`ci-wait-state.mts`, `pre-merge-readiness.mts`,
// `idd-merge-execute.mts`, `merged-pr-feedback-sweep.mts`) -- never unified
// across a field-selection, pagination, or failure-semantics delta, per the
// file-header rule above.

/** Result of a governance-style read that discriminates a masked `404`
 * (the response can't tell "genuinely nothing configured" from "the token
 * can't read this") from a real value, so the domain layer keeps deciding
 * how to treat the absence -- mirrors `getCollaboratorPermission`'s
 * existing "raw classified result, caller maps its own outcome" precedent.
 * Any non-404 failure still throws; this type only carries the 404 case. */
export type ProviderGovernanceReadOutcome<T> =
  | { outcome: 'ok'; value: T }
  | { outcome: 'not-found' };

/**
 * The outcome of {@link ProviderPort.getRepositoryFileBytesAtRef}. `ok`
 * carries the exact bytes of a regular file. The other three say why no bytes
 * were returned, so the caller never mistakes a directory or an oversized file
 * for an empty one.
 */
export type RepositoryFileBytesOutcome =
  | { outcome: 'ok'; bytes: Buffer }
  | { outcome: 'not-found' }
  | { outcome: 'not-a-file' }
  | { outcome: 'too-large' };

/** Backs {@link ProviderPort.getChangeRequestHeadShaAndAuthor}. */
export interface ProviderChangeRequestHeadShaAndAuthor {
  headSha: string;
  authorLogin: string;
  /** The PR's base branch: the trust boundary for policy reads (#3958). */
  baseRefName: string;
}

/** Backs {@link ProviderPort.getChangeRequestConvergenceView}. `closingIssuesReferences` is a raw passthrough (shape not inspected by this port). */
export interface ProviderChangeRequestConvergenceView {
  headSha: string;
  headRefName: string;
  authorLogin: string;
  url: string;
  closingIssuesReferences: unknown;
}

/** Backs {@link ProviderPort.getChangeRequestReadinessSnapshot} -- the
 * richest single `pr view` call in the codebase (deliberately avoids a
 * second `pr checks` round trip, #1483). `statusCheckRollup` and
 * `closingIssuesReferences` are raw passthroughs. */
export interface ProviderChangeRequestReadinessSnapshot {
  headSha: string;
  baseRefName: string;
  url: string;
  authorLogin: string;
  reviewDecision: string | null;
  statusCheckRollup: unknown;
  mergeable: string;
  mergeStateStatus: string;
  closingIssuesReferences: unknown;
  /** The pull request body (#3624), so the deferred-follow-up check can read
   * it from this one call instead of a second request. Optional so every
   * existing snapshot fixture stays valid; an absent body reads as no
   * mention, which can only add a blocker that a PR comment clears. */
  body?: string;
}

/** Backs {@link ProviderPort.getChangeRequestBranchAndChecks}. `statusCheckRollup` is a raw passthrough. */
export interface ProviderChangeRequestBranchAndChecks {
  headSha: string;
  baseRefName: string;
  statusCheckRollup: unknown;
}

/** Backs {@link ProviderPort.listMergedChangeRequests}. */
export interface ProviderMergedChangeRequestSummary {
  number: number;
  mergedAt: string;
}

/** Backs {@link ProviderPort.getMergedChangeRequestMeta}. */
export interface ProviderMergedChangeRequestMeta {
  number: number;
  merged: boolean;
  mergedAt: string | null;
  mergeCommitOid: string | null;
  /** The feature-branch commit reviewed before the merge, not the merge commit. */
  headRefOid: string | null;
}

/** One reply-target comment inside a review thread, as
 * {@link ProviderPort.listChangeRequestReviewThreadsWithComments} and
 * {@link ProviderPort.listChangeRequestReviewThreadsExtended} return it. */
export interface ProviderReviewThreadComment {
  body: string;
  url?: string;
  createdAt: string;
  updatedAt: string;
  authorLogin: string;
  /** The comment's parent review node id, when the query selects it (disposition-evidence matching). */
  pullRequestReviewId?: string | null;
  /** #3246: see {@link ProviderComment.lastEditedAt}'s doc comment for the
   * three-state contract. Unlike `ProviderComment`'s own opt-in, this is
   * always populated: the review-thread queries are already GraphQL, so
   * selecting one more field costs nothing extra. */
  lastEditedAt?: string | null;
  /** #3269: the comment's own GraphQL node id (`PullRequestReviewComment.id`),
   * optional so pre-#3269 fixtures keep compiling. Lets a caller batch-fetch
   * {@link ProviderPort.getReviewThreadCommentUserContentEdits} for exactly
   * this comment without a separate lookup. */
  id?: string;
}

/** Backs {@link ProviderPort.listChangeRequestReviewThreadsWithComments} --
 * shared by `review-activity-snapshot.mts` and `pre-merge-readiness.mts`
 * (byte-identical GraphQL query in both). Distinct from the minimal
 * {@link ProviderPort.listChangeRequestReviewThreads} (`{isResolved}[]`
 * only, #2266): this one also needs each thread's comment bodies/authors
 * for disposition-evidence matching. `id` is the thread's real GraphQL
 * node id (#2696) -- callers thread it into diagnostic output (e.g.
 * `dispositionEvidence.missingThreads[].id`) so a caller can identify
 * which thread to reply to without a separate positional lookup. */
export interface ProviderReviewThreadWithComments {
  id: string;
  isResolved: boolean | null;
  /** The login of GitHub's `PullRequestReviewThread.resolvedBy` (the actor
   * that resolved the thread). `null`, or an absent field, means no resolver
   * is known: the thread is unresolved, GitHub reports none, or its login is
   * not a non-empty string. Optional so a fixture that predates the field,
   * such as the in-memory fake adapter's, still compiles. */
  resolvedByLogin?: string | null;
  comments: ProviderReviewThreadComment[];
}

/** Backs {@link ProviderPort.listChangeRequestReviewThreadsExtended} --
 * `merged-pr-feedback-sweep.mts`'s own distinct query (selects `path`,
 * absent from the shared query above). */
export interface ProviderReviewThreadExtended {
  isResolved: boolean | null;
  path: string | null;
  comments: ProviderReviewThreadComment[];
}

/** Backs {@link ProviderPort.listChangeRequestReviewThreadCommentIds} --
 * `resolve-review-thread.mts`'s own distinct, leaner query (only the
 * GraphQL thread node id and each comment's REST-numeric `databaseId`,
 * needed to target a reply/resolution, not the thread's content). */
export interface ProviderReviewThreadCommentIds {
  threadId: string;
  isResolved: boolean | null;
  commentDatabaseIds: number[];
}

/** One GraphQL `PullRequestReviewComment.userContentEdits` revision -- see
 * {@link ProviderPort.getReviewThreadCommentUserContentEdits}. `diff` is
 * GitHub's own field name, but its value is the FULL rendered body as it
 * stood immediately after this edit (verified empirically against live
 * `userContentEdits` data on kurone-kito/idd-skill#3160/#3154/#3196 while
 * authoring #3269), not a line-level delta -- a caller reconstructs each
 * transition's before/after text from consecutive revisions' `diff`
 * values, not from this field alone. `null` for `diff`/`editorLogin`/
 * `deletedAt` (`deletedAt` stays `null` unless the revision was itself
 * deleted) matches GraphQL's own nullable fields; a `null` `diff` means
 * the revision's content is unavailable and must be treated as
 * unverifiable, never as an empty body. */
export interface ProviderReviewThreadCommentEdit {
  editedAt: string | null;
  diff: string | null;
  editorLogin: string | null;
  deletedAt: string | null;
}

/** Backs {@link ProviderPort.getReviewThreadCommentUserContentEdits} -- one
 * entry per requested comment node id. */
export interface ProviderReviewThreadCommentEditHistory {
  /** Echoes the requested node id back, so a caller can re-associate this
   * entry with the comment it fetched history for. */
  commentId: string;
  /** The `userContentEdits` connection's own `totalCount` -- see
   * {@link ProviderPort.getReviewThreadCommentUserContentEdits}'s doc
   * comment for why a caller must compare this against `edits.length`. */
  totalCount: number;
  edits: ProviderReviewThreadCommentEdit[];
}

/** Backs {@link ProviderPort.listChangeRequestGraphqlComments}. */
export interface ProviderGraphqlComment {
  body: string;
  url: string;
  createdAt: string;
  updatedAt: string;
  authorLogin: string;
  /** #3246: see {@link ProviderComment.lastEditedAt}'s doc comment for the
   * three-state contract. Always populated, like
   * {@link ProviderReviewThreadComment.lastEditedAt}. */
  lastEditedAt?: string | null;
}

/** Backs {@link ProviderPort.listChangeRequestGraphqlReviews}. */
export interface ProviderGraphqlReview {
  body: string;
  url: string;
  state: string;
  submittedAt: string | null;
  authorLogin: string;
  /** kurone-kito/idd-skill#3259: the reviewed commit's oid (GraphQL
   * `commit { oid }`), `null` when the connection omits it. Lets a caller
   * (`merged-pr-feedback-sweep.mts`) bind a `review-ack:` marker to THIS
   * specific review's own reviewed commit, mirroring
   * `ProviderReviewClauseNode.commitId` below. */
  commitOid: string | null;
  /** `comments.totalCount`; `null` means the review item count was unavailable. */
  commentCount?: number | null;
  /** True only when the complete fetched comment set is non-empty and reply-only. */
  replyOnly?: boolean;
}

/** One review node as {@link ProviderPort.getChangeRequestReviewsWithHeadCommitDate}
 * returns it -- distinct field set from {@link ProviderGraphqlReview} (no
 * `url`; adds the review's own node `id`, `authorTypename`, and
 * `commentCount`), matching `review-clause.mts`'s own Clause-1 evidence
 * shape. */
export interface ProviderReviewClauseNode {
  id: string;
  authorLogin: string;
  authorTypename: string | null;
  submittedAt: string | null;
  commitId: string | null;
  commentCount: number | null;
  body: string | null;
  /** #3262: `true` when this review's comments connection was not
   * truncated, carries at least one comment, and every comment is a reply
   * to an existing thread (a bot replying inside a thread instead of
   * posting a fresh review) -- see `review-clause.mts`'s
   * `ReviewPayload.replyOnly` for how this is consumed. Optional (unlike
   * this interface's other fields) so every existing fixture literal that
   * predates #3262 -- built without this field -- keeps typechecking;
   * absent reads the same as `false` ("not reply-only"). */
  replyOnly?: boolean;
  /** kurone-kito/idd-skill#4015: the review's GraphQL `state`
   * (`APPROVED`, `COMMENTED`, `CHANGES_REQUESTED`, ...). The advisory gate
   * reads it to find a trusted maintainer's approval of a pull request that
   * changes the gate's own decision rules. Optional so fixture literals that
   * predate it keep typechecking; absent reads as "not an approval". */
  state?: string | null;
}

/** Backs {@link ProviderPort.getChangeRequestReviewsWithHeadCommitDate}. */
export interface ProviderReviewsWithHeadCommitDate {
  reviews: ProviderReviewClauseNode[];
  headCommittedAt: string;
}

/** Backs {@link ProviderPort.getChangeRequestAuthor}. */
export interface ProviderChangeRequestAuthor {
  login: string;
  typename: string | null;
}

/** One review-thread comment as
 * {@link ProviderPort.listChangeRequestReviewThreadsWithAuthorType} returns
 * it -- like {@link ProviderReviewThreadComment} but also selects
 * `author.__typename` (`advisory-convergence.mts`'s own distinct query;
 * neither `listChangeRequestReviewThreadsWithComments` nor
 * `listChangeRequestReviewThreadsExtended` select this field). */
export interface ProviderReviewThreadCommentWithAuthorType {
  body: string;
  createdAt: string;
  updatedAt: string;
  authorLogin: string;
  authorTypename: string | null;
  pullRequestReviewId: string | null;
  /** #3246: see {@link ProviderComment.lastEditedAt}'s doc comment for the
   * three-state contract. Always populated, like
   * {@link ProviderReviewThreadComment.lastEditedAt}. */
  lastEditedAt?: string | null;
  /** #3269: see {@link ProviderReviewThreadComment.id}'s doc comment. */
  id?: string;
}

/** Backs {@link ProviderPort.listChangeRequestReviewThreadsWithAuthorType}. */
export interface ProviderReviewThreadWithAuthorType {
  id: string;
  isResolved: boolean | null;
  /** See {@link ProviderReviewThreadWithComments.resolvedByLogin}. */
  resolvedByLogin?: string | null;
  comments: ProviderReviewThreadCommentWithAuthorType[];
}

/**
 * Backs {@link ProviderPort.listCheckRunWorkflowPaths} -- one entry per LIVE
 * check-run instance of the queried name on a commit (kurone-kito/idd-skill#2926).
 * `detailsUrl` is the check-run's own `detailsUrl` value, included ONLY so a
 * caller can correlate this entry back to the `statusCheckRollup` entry it
 * describes (that fixed `gh pr view --json statusCheckRollup` shape carries
 * no check-run database id) -- never re-parsed for a run id or otherwise
 * treated as evidence here. `workflowPath` is sourced from
 * `checkSuite.workflowRun.file.path`, GitHub's own check-suite-to-workflow-
 * run association, `null` when that association (or its `file`) is absent.
 * `event` (kurone-kito/idd-skill#3256) is sourced from the same
 * `checkSuite.workflowRun.event` association -- the triggering event GitHub
 * recorded for that run (e.g. `pull_request`, `pull_request_target`), `null`
 * under the identical absence condition as `workflowPath`. A caller must
 * fail closed (never silently proceed) whenever `detailsUrl` repeats across
 * the returned entries, or across the rollup entries it is matched
 * against -- see `pre-merge-readiness.mts`'s call site for why an attacker
 * copying a genuine check-run's own `detailsUrl` verbatim makes this the
 * only safe outcome. The same repeated-`detailsUrl` fail-closed rule
 * protects `event` too, since it is resolved from the identical join.
 */
export interface ProviderCheckRunWorkflowPath {
  detailsUrl: string;
  workflowPath: string | null;
  event: string | null;
}

/**
 * Provider port: the operation surface `discover-*.mts`, `claim-approval-
 * gate.mts`, `post-idd-marker.mts`, `resume-claim-routing.mts`,
 * `resume-route-selection.mts`, `idd-roadmap-audit-execute.mts`, and
 * `collaborator-permission.mts` consume instead of `gh`/GitHub endpoints
 * directly (#2266). The change-request methods here are a MINIMAL surface
 * for `resume-route-selection.mts` only -- #2267 extends this same surface
 * for its own broader change-request/review/check migration; method names
 * are chosen so #2267 adds to it rather than renaming it.
 */
export interface ProviderPort {
  /** repository-identity */
  resolveRepositoryLocator(): ProviderRepositoryLocator;

  /**
   * repository-identity. Throws on total failure (REST-then-GraphQL
   * fallback, matches `gh-exec.mts`'s existing `resolveViewerLogin`). The
   * adapter applies `GH_TEXT_LOOP_TIMEOUT_OPTIONS` to the REST leg --
   * `resume-claim-routing.mts`'s pre-migration call already used that
   * profile (the strictest of this method's callers), and since
   * `DEFAULT_GH_TIMEOUT_MS` already equals its 30s timeout, the only
   * actual delta is stdin-hang immunity (`stdio: ['ignore', ...]`), which
   * is strictly hang-preventing and never output-changing for every other
   * caller -- transport hygiene the port encapsulates, not a distinct
   * call shape. The GraphQL fallback leg keeps its own defaults, matching
   * `gh-exec.mts`'s original behavior (options thread to the REST leg
   * only).
   */
  resolveViewerLogin(): string;

  /**
   * repository-identity. Never throws; returns a sentinel on failure
   * instead (matched `idd-roadmap-audit-execute.mts`'s own
   * `resolveViewerLogin`, purpose-built to fix #1396's silent-failure
   * regression -- that local function is now deleted, this method having
   * fully absorbed its job as its sole consumer). REST-only, no GraphQL
   * fallback -- distinct contract from {@link resolveViewerLogin} above,
   * not a variant of it. Applies `GH_TEXT_LOOP_OPTIONS` to match the
   * original call exactly (an earlier draft omitted it, silently dropping
   * the stdin-ignore profile #1396 exists for; corrected before any
   * consumer existed).
   */
  resolveViewerLoginSafe(): {
    viewerLogin: string;
    viewerLoginUnavailable: boolean;
  };

  /**
   * work-items. Full object; null on a genuine 404, throws (typed
   * {@link ProviderError} where the adapter can classify it) on any other
   * failure -- pins `discover-viability-gate.mts`'s existing fail-closed
   * routing as the method's contract.
   */
  getWorkItem(number: number): ProviderWorkItem | null;

  /**
   * work-items. Paginated, pull-requests excluded from results. Full
   * object per item (not the summary shape) -- REST returns the full
   * issue payload regardless of field selection, and
   * `discover-orphan-filter.mts`'s `fetchOpenIssues` needs `labels`,
   * `body`, `url`, and `milestone` alongside `number`/`title`. `state` is
   * passed through in REST's raw lowercase form (unlike
   * {@link getWorkItem}'s uppercased `state`) to keep this method's output
   * byte-stable with `fetchOpenIssues`'s pre-migration CLI output --
   * downstream comparisons already re-uppercase defensively.
   */
  listOpenWorkItems(): ProviderWorkItem[];

  /**
   * work-items. GitHub search-query syntax is an adapter-internal detail.
   * Full object per item, like {@link listOpenWorkItems} -- GitHub's REST
   * search/issues endpoint returns full issue resources regardless of
   * field selection, and `discover-readiness-check.mts`'s
   * `buildRoadmapMarkerResolver` needs `state`/`body`/`labels`/`url`
   * alongside `number`/`title`.
   */
  searchWorkItems(query: string): ProviderWorkItem[];

  /**
   * work-items. Fetches the full paginated timeline; per-caller filtering
   * (labeled-only vs. every event type, any special header) stays in the
   * domain helper, matching today's split between callers.
   */
  getWorkItemTimeline(number: number): ProviderTimelineEvent[];

  /**
   * work-items (issues only -- see the file header's `getWorkItem*` vs
   * `*ChangeRequest*` split; a pull request's own body-edit history is a
   * separate, unimplemented surface, even though GraphQL's
   * `userContentEdits` field is not itself issue-exclusive -- both
   * `Issue` and `PullRequest` implement the underlying `UpdatableComment`
   * interface). The GraphQL `Issue.userContentEdits { editedAt editor {
   * login } }` read (#2762, widened by #2767 to also select `editor`) --
   * the only place GitHub records a body edit; a REST timeline `edited`
   * event with a `changes.body` payload is never emitted for a real edit.
   * Reads the full edit history, paginating backward in pages of 100
   * (`last: 100`, not `first`) until GitHub reports no earlier page,
   * bounded by an internal page cap that throws rather than silently
   * truncating (#2767: the `trustedEditor` signal needs every editor, not
   * just the most recent ones -- unlike the pre-#2767 single-page
   * implementation this doc comment originally described). Returns edits
   * in ascending `editedAt` order regardless of the backward page-fetch
   * order; `editorLogin` is `null` for a deleted/ghost editor account
   * (GitHub still records the edit but the `editor` field resolves to
   * `null`) -- callers that need a trust decision must treat `null` as
   * untrusted, not skip it. Throws on any `gh` failure, matching
   * {@link getWorkItemTimeline}'s throw-on-failure contract rather than
   * swallowing it.
   */
  getWorkItemUserContentEdits(number: number): ProviderUserContentEdit[];

  /**
   * work-items (issues only). Keeps returning just the `editedAt` values
   * (#2762's original shape) for the callers that only ever needed
   * timestamps -- `discover-readiness-check.mts`,
   * `discover-orphan-filter.mts`, `claim-approval-gate.mts`, all of which
   * only need the *newest* edit's timestamp (they compute the maximum
   * over the returned array themselves; none assumes a particular
   * order) -- so none of them needed a call-site change when #2767 added
   * editor identity. Deliberately NOT a thin wrapper over
   * {@link getWorkItemUserContentEdits} (Codex review, PR #2840, round
   * 12; it was for one round before this fix): that method's full
   * backward pagination (needed so the `trustedEditor` signal sees every
   * editor) is unnecessary and actively harmful here -- the true newest
   * edit is always present in a single bounded `last:100` page
   * regardless of total edit count, so paginating further only adds
   * GraphQL cost, and that method's 1,000-edit page-cap throw would turn
   * a freshness-only read into a hard failure for a large edit history.
   */
  getWorkItemUserContentEditTimestamps(number: number): string[];

  /**
   * work-items. The distinct `gh issue view --json state --jq .state` call
   * shape -- GraphQL-resolved, NOT the REST `issues/{number}` shape
   * {@link getWorkItem} uses. Not interchangeable: empirically, `gh issue
   * view` on a PR number returns `MERGED` (a value REST's issue state
   * never produces), so a caller that needs to distinguish an issue from a
   * PR reference cannot substitute `getWorkItem`'s `.state` here. Returns
   * `null` both on ANY failure (unlike `getWorkItem`, this does not
   * distinguish a 404 from another failure) and on a successful-but-empty
   * response -- matches `discover-orphan-filter.mts`'s existing blanket
   * try/catch plus its `state || 'UNRESOLVABLE'` fallback exactly; the
   * caller maps `null` to its own sentinel.
   */
  getWorkItemState(number: number): string | null;

  /** work-items, write. */
  closeWorkItem(number: number, reason: string): void;

  /**
   * work-items. Issue-side `closedByPullRequestsReferences`, one page per
   * call (caller drives pagination) -- matches
   * `idd-roadmap-audit-execute.mts`'s `hasOpenClosingPr` call shape.
   */
  getWorkItemClosingPullRequestsPage(
    number: number,
    after: string | null,
  ): ProviderClosingPullRequestsPage;

  /**
   * work-items. Single unpaginated `last:100` CONNECTED/DISCONNECTED
   * timeline fetch; adapter swallows failures and returns an empty array
   * (fail-open) -- a genuine lookup failure is therefore indistinguishable
   * from "no connected PR" here, so this method is unsuitable for a trust
   * decision that must tell the two apart. `resume-claim-routing.mts`'s
   * `fetchOpenLinkedPrReferences` used to call this method but moved to
   * the paginated, throw-on-failure {@link getConnectedPullRequestEventsPage}
   * instead (#3276), which also removes this method's silent `last:100`
   * truncation; no caller uses this method today. Kept on the port
   * interface for now rather than removed, since no other caller needs
   * the change and removal is unrelated cleanup. NOT the same operation as
   * {@link getConnectedPullRequestEventsPage}: different query,
   * different pagination, different failure philosophy -- see #2266's B2
   * plan critique-driven revision for why these stay separate.
   */
  getConnectedPullRequestEventsSingle(
    number: number,
  ): ProviderConnectedPrEvent[];

  /**
   * work-items. Full forward-paginated CONNECTED/DISCONNECTED timeline,
   * one page per call (caller drives pagination and its own fail-closed
   * incomplete-page handling) -- matches
   * `idd-roadmap-audit-execute.mts`'s `hasOpenConnectedPr` call shape.
   */
  getConnectedPullRequestEventsPage(
    number: number,
    after: string | null,
  ): {
    events: ProviderConnectedPrEvent[];
    hasNextPage: boolean;
    endCursor: string | null;
  };

  /**
   * work-items/change-requests boundary. The distinct PR-side
   * `closingIssuesReferences` technique `discover-shared-file-overlap.mts`'s
   * `fetchOpenPrLinkedIssues` uses today -- a single best-effort scan across
   * every open PR, called ONCE per run, NOT a per-issue lookup (an earlier
   * draft of this method took an issue number and re-scanned the full open-PR
   * list per call, which would have replayed that scan once per candidate
   * issue; corrected here before any consumer existed). `limit` is the
   * caller's own advisory-signal page cap (matches the file's existing
   * `OPEN_PR_SCAN_LIMIT`), not a fixed transport constant -- a repo with more
   * open PRs than `limit` silently drops the overflow, the file's existing
   * best-effort contract, unchanged. Returns the flattened, deduplicated set
   * of every issue number referenced by any open PR's
   * `closingIssuesReferences` within that cap.
   */
  listIssueNumbersClosedByOpenChangeRequests(limit: number): number[];

  /** work-items. Issue-branch ref scan (`git/matching-refs/heads/issue/`). */
  listIssueBranchRefs(): string[];

  /**
   * comments-and-labels. Paginated; the most repeated existing operation.
   *
   * `options.timeoutMs`, when supplied, overrides the default paginated
   * `gh --paginate` timeout (#2754, chatgpt-codex-connector review on PR
   * #2788) -- same rationale as {@link ProviderPort.getChangeRequestHeadSha}'s
   * own `options.timeoutMs`. Omit it to keep that default unchanged.
   *
   * `options.includeEditState` (#3246, #3590), when `true`, reads the
   * comment log through one paginated GraphQL `comments(first: 100)`
   * connection that selects {@link ProviderComment.lastEditedAt} on every
   * node. It does not call REST and does not fall back to REST when
   * GraphQL fails. A caller that omits it (the default) leaves
   * `lastEditedAt` `undefined` on every returned comment and uses the
   * REST issues-comments endpoint with explicit `per_page=100`. When the
   * opt-in read fails or comes back incomplete for any comment, this
   * method throws rather than returning a partial or `null`-defaulted
   * result.
   */
  listWorkItemComments(
    number: number,
    options?: { timeoutMs?: number; includeEditState?: boolean },
  ): ProviderComment[];

  /**
   * comments-and-labels, write. Adapter posts via stdin-JSON (`--input -`),
   * preserving the existing constraint that `gh issue comment --body=` /
   * `gh pr comment` drop HTML-comment-first bodies. Consolidates
   * `post-idd-marker.mts`'s and `idd-roadmap-audit-execute.mts`'s two
   * independent existing implementations of this same shape.
   *
   * The GitHub adapter retries a bounded number of times only when a
   * failure may have landed ambiguously server-side (a `5xx`, a `403`
   * secondary rate limit, or an undetermined status such as a timeout),
   * and only after a fresh duplicate-body re-read of the target's
   * comments confirms no match -- a `401`/`404`/`422` fails immediately
   * with no retry, and a failed re-read (or a `Retry-After` wait beyond a
   * bounded cap) throws instead of guessing (#3275). Callers should treat
   * any thrown error as "not verified" rather than assuming the comment
   * was never posted.
   */
  postWorkItemComment(number: number, body: string): ProviderPostedComment;

  /** permissions. Raw classified result; each caller maps outcomes onto
   * its own existing shape (see #2266 B2 plan for the two divergent
   * existing callers this preserves). */
  getCollaboratorPermission(
    login: string,
  ): ProviderCollaboratorPermissionResult;

  /** change-requests (minimal surface for resume-route-selection.mts). */
  getChangeRequest(number: number): ProviderChangeRequestState | null;

  /**
   * change-requests. The distinct `gh pr view --json headRefOid --jq
   * .headRefOid` call shape `post-idd-marker.mts`'s `headShaFromPr` uses --
   * NOT unified with {@link getChangeRequest} despite both being `gh pr
   * view` calls: different `--json` field selection is a genuinely
   * different GraphQL-backed query (unlike REST's always-full-object
   * behavior), and the two callers have different failure philosophies
   * (this one throws on ANY failure, no 404-to-null mapping) -- pins
   * `headShaFromPr`'s existing no-try/catch-here contract. SHA-format
   * validation stays in the domain.
   *
   * `options.timeoutMs`, when supplied, overrides the default single-call
   * `gh` timeout (#2754, chatgpt-codex-connector review on PR #2788) --
   * lets a caller budgeting a larger best-effort step (e.g. a hide-at-
   * post-time pass with its own overall deadline) bound this one call to
   * whatever time remains, rather than always consuming the port's own
   * default. Omit it to keep that default unchanged.
   */
  getChangeRequestHeadSha(
    number: number,
    options?: { timeoutMs?: number },
  ): string;

  /**
   * change-requests (minimal surface for resume-route-selection.mts). Two
   * failure recoveries preserved from the pre-migration `ghJson`/
   * `recoverJsonFromGhFailure` wrapper this replaces, both load-bearing, not
   * generic hygiene: `gh pr checks --required` exits non-zero on a repo/PR
   * with no required checks configured -- a routine state this method must
   * report as `[]` (letting the caller preserve the explicit state through
   * `listRequiredChecksSummary`), not throw on -- and `gh pr checks` is documented to exit
   * non-zero while checks are still failing/pending even with `--json`,
   * the very state this method exists to classify, so the
   * stdout-on-failure fallback is not speculative hardening. An earlier
   * draft of this method (corrected here before any consumer existed) had
   * neither recovery and would have thrown on both of those routine cases.
   */
  listRequiredChecks(number: number): ProviderRequiredCheck[];

  /**
   * change-requests. The same required-check query as
   * {@link ProviderPort.listRequiredChecks}, while preserving whether an
   * explicit no-required-checks response was recovered. A valid empty JSON
   * result stays `noRequiredChecksConfigured: false` so callers can fail
   * closed when the required set is unavailable or not yet generated.
   */
  listRequiredChecksSummary(number: number): ProviderRequiredChecksSummary;

  /** change-requests (minimal surface for resume-route-selection.mts). */
  listReviews(number: number): unknown[];

  /** change-requests (minimal surface for resume-route-selection.mts). */
  listOpenChangeRequests(): ProviderChangeRequestSummary[];

  /**
   * change-requests. Full-walk pagination of PR review-thread resolution
   * status -- `resume-route-selection.mts`'s own `fetchReviewThreads`
   * GraphQL loop, matched exactly. The adapter drives every page
   * internally, unlike {@link getWorkItemClosingPullRequestsPage}'s
   * caller-driven one-page-per-call shape: this file's only caller walks to
   * completion in one call, never inspects a cursor itself. A page with
   * `hasNextPage: true` but a missing `endCursor` throws -- preserved from
   * the pre-migration loop (a malformed payload would otherwise silently
   * undercount unresolved threads), not an artifact of migration.
   */
  listChangeRequestReviewThreads(
    number: number,
  ): { isResolved: boolean | null }[];

  /**
   * work-items, async, traversal-only (see the header comment above). The
   * distinct bounded-concurrency shape `discover-roadmap-graph.mts`'s
   * `buildIssueLoader` uses: non-blocking `ghTextAsync` (several in flight
   * at once, bounded by the traversal's own `mapPool`), bounded-retried
   * (#1394) with a custom classifier that does NOT retry a genuine 404 or
   * an inaccessible-issue failure (403/410/451, or their equivalent
   * stderr-text signature) -- only a transient failure (a truncated
   * captured stdout, a network hiccup) gets the extra bounded attempts.
   * `not-found` and `inaccessible` are reached on the FIRST attempt,
   * byte-identical to no retry wrapper at all. NOT unified with
   * {@link getWorkItem}: that method's `null`-on-404/throw-on-other
   * contract has no room for a THIRD outcome (inaccessible) without either
   * losing the retry-skip distinction or forcing the traversal to
   * re-derive it from a thrown {@link ProviderError}'s category, which
   * cannot express 410/451 as the same bucket as 403 the way this file's
   * own classification does.
   */
  getWorkItemForTraversalAsync(
    number: number,
  ): Promise<ProviderTraversalIssueLookup>;

  /**
   * work-items, async, traversal-only. Full-walk pagination of GitHub's
   * native `subIssues` connection -- `discover-roadmap-graph.mts`'s
   * `buildSubIssueLoader` shape, a query no other port method covers.
   * Bounded-retried (#1394) PER PAGE with the default retry-everything
   * classifier (no pre-existing REST-status classification to preserve,
   * unlike {@link getWorkItemForTraversalAsync}). Both fail-fasts from the
   * pre-migration loop stay inside: an absent `subIssues` connection, and
   * `hasNextPage: true` with a missing `endCursor` (matches
   * {@link listChangeRequestReviewThreads}'s established shape). Returns
   * the raw, un-deduped `nodes` flattened across every page -- NOT
   * numbers: `discover-roadmap-graph.mts`'s own `normalizeSubIssueNumbers`
   * already does that coercion-plus-dedup and is reused elsewhere in the
   * same file (`getReferences`'s native-sub-issue path), so duplicating
   * it here would fork one small pure function into two copies.
   */
  listWorkItemSubIssueNodesAsync(number: number): Promise<unknown[]>;

  /**
   * comments-and-labels, async, traversal-adjacent (NOT part of the
   * concurrent hot path -- `discover-roadmap-graph.mts`'s pre-migration
   * `buildCommentLoader` runs its per-page `gh` call through the
   * SYNCHRONOUS `ghText`, same as every other comment fetch in this
   * migration; the method is only `async` because {@link withBoundedRetry}
   * (#1394, one retry classifier shared with every other traversal loader)
   * needs one). Raw passthrough by design, NOT {@link ProviderComment}:
   * `ClaimStateResolution.loadComments`'s own contract deliberately keeps
   * its element type `unknown` rather than promise a shape the loader
   * never guaranteed pre-migration (its own doc comment says so), and
   * `discover-orphan-filter.mts` already depends on that looseness through
   * `buildClaimStateResolution`. NOT the same operation as
   * {@link listWorkItemComments}: that method's single `--paginate` call
   * retries (if at all) the WHOLE fetch, where this one retries one page
   * at a time -- a real granularity difference, not interchangeable.
   *
   * `options.includeEditState` (#3246, #3590): same opt-in contract as
   * {@link ProviderPort.listWorkItemComments}'s own option of the same
   * name, including the single paginated GraphQL collection and the
   * no-REST-fallback rule. Since this method's return type is a raw
   * passthrough, not {@link ProviderComment}, an opted-in row is shaped
   * like a REST issue comment (`id`, `node_id`, `body`, `created_at`,
   * `updated_at`, `user.login`) plus snake_case `last_edited_at`, rather
   * than the port's camelCase `lastEditedAt`. A caller that omits the
   * option keeps the REST page loop and does not add `last_edited_at`.
   */
  listWorkItemCommentsWithRetryAsync(
    number: number,
    options?: { includeEditState?: boolean },
  ): Promise<unknown[]>;

  /**
   * work-items. `gh search issues`, the distinct server-side search
   * technique `discover-roadmap-graph.mts`'s `buildOpenRoadmapRootsLoader`
   * uses for `--all-roadmaps` root discovery (a body-marker search, unioned
   * by the caller with the configured legacy roots) -- not `listOpenWorkItems`/
   * `searchWorkItems`'s REST list/search shape. `limit` is GitHub search's
   * own hard per-query result cap (not a caller-tunable advisory bound like
   * `listIssueNumbersClosedByOpenChangeRequests`'s), passed through rather
   * than hardcoded in the adapter so the domain's own
   * `warnOnSearchResultCap` truncation check and this call share one
   * source of truth instead of two independent literals that could drift.
   * Raw passthrough (`unknown[]`): the caller re-confirms each hit's
   * marker with its own regex over the raw `body` field, and truncation
   * detection needs the untouched result-array length.
   */
  searchOpenWorkItems(query: {
    label?: string;
    matchBody?: string;
    fields: string[];
    limit: number;
    /**
     * #3624: a caller that must never read a failed search as "zero hits" sets
     * this. The adapter then throws on empty output, the literal `null`, or
     * any non-array JSON (for example a rate-limit object printed with exit
     * 0) instead of mapping each to an empty list. Absent keeps the lenient
     * mapping `discover-roadmap-graph.mts`'s root loader relies on.
     */
    strict?: boolean;
  }): unknown[];

  // --- #2267 additions below. -------------------------------------------

  /** repository-identity. `gh api repos/{owner}/{repo} --jq
   * .default_branch`, `null` on any failure -- delegates to `gh-exec.mts`'s
   * existing shared `readGithubRepoDefaultBranch` (#2272), already reused
   * by `pre-merge-readiness.mts`, `ci-wait-state.mts`, and
   * `idd-merge-execute.mts` today. */
  getRepositoryDefaultBranch(owner: string, repo: string): string | null;

  /**
   * repository-identity. Never throws; matches `resolveViewerLoginSafe`'s
   * never-throw contract but for `gh api app --jq '.slug // .app_slug //
   * empty'` -- a distinct query, not a variant of it.
   */
  resolveViewerAppSlugSafe(): { appSlug: string; unavailable: boolean };

  /**
   * repository-identity. Same query/never-throw contract as
   * {@link resolveViewerLoginSafe}, but `advisory-convergence.mts`'s own
   * call varies its subprocess stdio by `GITHUB_ACTIONS` (piped/silent in
   * CI, inherited/visible locally) so a human watching a local run still
   * sees the underlying `gh` stderr -- not a query difference, but not
   * "never output-changing" either (a local run's visible stderr changes),
   * so it gets its own method rather than folding into the existing one
   * (whose doc comment pins exact-options-match for its own consumer).
   */
  resolveViewerLoginSafeQuiet(): {
    viewerLogin: string;
    viewerLoginUnavailable: boolean;
  };

  /**
   * repository-identity, read. `contents/{path}?ref=` GET, full response
   * object; 404 (masked-403-per-GitHub's-docs) tolerated as `null` at the
   * transport level -- `pre-merge-readiness.mts`'s CODEOWNERS fallback
   * chain probes several candidate paths and expects a clean `null` to try
   * the next one. Distinct from {@link getRepositoryFileContentAtRef}
   * below: different content-negotiation path (query-string `ref`, no
   * `--jq` narrowing) and a different repo-scoping caller (this one is
   * always the port's own ambient repo via explicit owner/repo, matching
   * every other two-arg repo method here).
   */
  getRepositoryContentAtRef(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): unknown | null;

  /**
   * repository-identity, read. `contents/{path}` GET via `--field ref=`
   * (not a query string) narrowed to `.content` (base64), scoped by an
   * explicit `repoRef` (`<owner>/<repo>`) that `idd-merge-execute.mts`'s
   * own `--owner`/`--repo` collector flags can point at a DIFFERENT repo
   * than the port's own ambient locator -- the one genuinely cross-repo
   * call in this migration. `not-found` on a 404; any other failure
   * throws (the caller's pre-migration `deriveGhHttpStatus` re-check on a
   * thrown error is replaced by this explicit outcome instead of trying to
   * preserve that pattern across the port boundary).
   */
  getRepositoryFileContentAtRef(
    repoRef: string,
    path: string,
    ref: string,
  ): ProviderGovernanceReadOutcome<string>;

  /**
   * The exact bytes of a repository file at a ref. Reads through the raw media
   * type, because the base64 `content` in the object form is truncated for
   * some files above about 1 MB. `path` is the unencoded repository path. The
   * outcome is classified before any raw request: `not-found`, `not-a-file`
   * (directory, symlink, submodule), or `too-large` (above 104,857,600 bytes)
   * are returned with no second request. A failed read throws.
   */
  getRepositoryFileBytesAtRef(
    owner: string,
    repo: string,
    path: string,
    ref: string,
  ): RepositoryFileBytesOutcome;

  /**
   * permissions. `orgs/{org}/teams/{slug}/memberships/{login}` `--jq
   * .state`, never throws (matches
   * `resolveViewerClassicBypassTeamSlugs`'s existing fail-open '' default).
   */
  getTeamMembershipStateSafe(
    org: string,
    teamSlug: string,
    login: string,
  ): string;

  /**
   * change-requests. `pr view --json headRefOid,author,baseRefName` -- the
   * distinct three-field shape `review-activity-snapshot.mts` uses (throws on any
   * failure, no 404-to-null mapping, matching that file's pre-migration
   * no-try/catch call).
   */
  getChangeRequestHeadShaAndAuthor(
    number: number,
  ): ProviderChangeRequestHeadShaAndAuthor;

  /**
   * change-requests. `pr view --json headRefOid,headRefName,author,url`
   * plus a GraphQL read of `closingIssuesReferences` (#4721) -- the distinct
   * shape `advisory-convergence.mts` uses.
   */
  getChangeRequestConvergenceView(
    number: number,
  ): ProviderChangeRequestConvergenceView;

  /**
   * change-requests. `pr view --json headRefOid,baseRefName,url,author,
   * reviewDecision,statusCheckRollup,mergeable,mergeStateStatus,body` plus a
   * GraphQL read of `closingIssuesReferences` (#4721) -- the distinct shape
   * `pre-merge-readiness.mts` uses (deliberately folds check status into the
   * `pr view` call rather than a second `pr checks` round trip, #1483).
   */
  getChangeRequestReadinessSnapshot(
    number: number,
  ): ProviderChangeRequestReadinessSnapshot;

  /**
   * change-requests. `pr view --json headRefOid,baseRefName,
   * statusCheckRollup` -- the distinct three-field shape `ci-wait-state.mts`
   * uses.
   */
  getChangeRequestBranchAndChecks(
    number: number,
  ): ProviderChangeRequestBranchAndChecks;

  /**
   * change-requests. `pr view --json headRefOid --jq .headRefOid` narrowed
   * further with `--jq .head.ref`-equivalent branch-name extraction (REST
   * `.head.ref`, NOT `.headRefOid`) -- `resolve-review-thread.mts`'s own
   * distinct call, not interchangeable with
   * {@link ProviderPort.getChangeRequestHeadSha} (sha, not branch name).
   */
  getChangeRequestHeadRef(number: number): string;

  /**
   * change-requests. `pr list --state merged --json number,mergedAt
   * [--search merged:>=date]` -- distinct from
   * {@link ProviderPort.listOpenChangeRequests} (open-only, different
   * fields). `sinceDate` (`YYYY-MM-DD` or `null`) maps to the optional
   * `--search` filter `merged-pr-feedback-sweep.mts` applies.
   */
  listMergedChangeRequests(
    limit: number,
    sinceDate: string | null,
  ): ProviderMergedChangeRequestSummary[];

  /**
   * change-requests. GraphQL `pullRequest(number){number merged mergedAt
   * headRefOid mergeCommit{oid}}` -- `null` when the PR is not (yet) merged,
   * matching `merged-pr-feedback-sweep.mts`'s existing `pr.merged` guard.
   */
  getMergedChangeRequestMeta(
    number: number,
  ): ProviderMergedChangeRequestMeta | null;

  /**
   * change-requests. {@link getMergedChangeRequestMeta} for several pull
   * requests in one provider call, deduplicated, so a caller that already
   * knows every number it will verify pays one round trip instead of one per
   * pull request. The result holds exactly one entry per distinct requested
   * number, `null` for a pull request that is not merged (the same meaning as
   * the single read). It is all-or-nothing: when the provider cannot answer
   * every number cleanly (a GraphQL error, a missing or mismatched answer, a
   * malformed shape) it throws and returns no partial result, so a caller
   * falls back to the single reads and keeps their failure meaning. An empty
   * list returns an empty result without a call. An adapter bounds the size of
   * one call and throws above its bound, so a caller sends small groups (the
   * GitHub adapter allows 25 distinct numbers).
   */
  getMergedChangeRequestMetaBatch(
    numbers: readonly number[],
  ): Map<number, ProviderMergedChangeRequestMeta | null>;

  /**
   * change-requests, write. REST POST
   * `pulls/{pr}/comments/{commentId}/replies`, JSON stdin body -- distinct
   * from {@link ProviderPort.postWorkItemComment} (issues-comments API, a
   * different endpoint); this one replies under a specific review comment.
   */
  postReviewCommentReply(
    number: number,
    commentId: number,
    body: string,
  ): { id: number };

  /**
   * change-requests, write. GraphQL mutation `resolveReviewThread(input:
   * {threadId})`; throws unless the response confirms `isResolved ===
   * true` (matches `resolve-review-thread.mts`'s existing verification).
   */
  resolveChangeRequestReviewThread(threadId: string): void;

  /** change-requests, cross-repo. `pr view -R {owner}/{repo} --json
   * headRefOid --jq .headRefOid`, throws on any failure -- the explicit-
   * repo sibling of {@link ProviderPort.getChangeRequestHeadSha} that
   * `idd-merge-execute.mts`'s own `--owner`/`--repo` collector flags need
   * (see {@link getRepositoryFileContentAtRef} for why this file alone
   * gets cross-repo methods). */
  getChangeRequestHeadShaAtRepo(
    owner: string,
    repo: string,
    number: number,
  ): string;

  /** change-requests, cross-repo. `pr view -R {owner}/{repo} --json
   * headRefName --jq .headRefName`, throws on any failure -- used by
   * `idd-merge-execute.mts`'s local-head-drift advisory (#2453) to learn
   * the PR's own branch name, with the same cross-repo scope as
   * {@link ProviderPort.getChangeRequestHeadShaAtRepo}. */
  getChangeRequestHeadRefNameAtRepo(
    owner: string,
    repo: string,
    number: number,
  ): string;

  /** change-requests, cross-repo. `pr view -R {owner}/{repo} --json
   * mergeable,mergeStateStatus`, `null` on failure -- the explicit-repo
   * sibling of {@link ProviderPort.getChangeRequest}. */
  getChangeRequestAtRepo(
    owner: string,
    repo: string,
    number: number,
  ): ProviderChangeRequestState | null;

  /** change-requests, cross-repo. `pr view -R {owner}/{repo} --json
   * state,mergedAt,headRefOid`, `null` on a 404 -- the post-failure
   * read-back `idd-merge-execute.mts` makes after a failed merge command
   * (#3681). Every other failure throws, like
   * {@link ProviderPort.getChangeRequestAtRepo}. */
  getChangeRequestOutcomeAtRepo(
    owner: string,
    repo: string,
    number: number,
  ): ProviderChangeRequestOutcome | null;

  /** change-requests, cross-repo, write. `pr merge -R {owner}/{repo}
   * --merge --match-head-commit {headSha}`. */
  mergeChangeRequestAtRepo(
    owner: string,
    repo: string,
    number: number,
    headSha: string,
  ): string;

  /** change-requests, cross-repo, write. Same as
   * {@link mergeChangeRequestAtRepo} plus `--admin` -- a separate method
   * per the port's one-op-per-call-shape rule (no flag parameter). */
  mergeChangeRequestAdminAtRepo(
    owner: string,
    repo: string,
    number: number,
    headSha: string,
  ): string;

  /**
   * change-requests. `pr checks --json name,state,completedAt` WITHOUT
   * `--required` -- every check, not just the required subset
   * {@link ProviderPort.listRequiredChecks} returns. Same two recoveries as
   * that method (routine non-zero exit on no-checks-configured or still-
   * pending/failing checks).
   */
  listChangeRequestChecks(number: number): ProviderRequiredCheck[];

  /**
   * change-requests. REST unpaginated `pulls/{pr}/requested_reviewers`,
   * flattened to logins.
   */
  getChangeRequestRequestedReviewerLogins(number: number): string[];

  /**
   * change-requests. GraphQL `reviewRequests(first:100){nodes{
   * requestedReviewer{...on Bot/User/Mannequin{login}}}}` -- distinct
   * transport/shape from
   * {@link getChangeRequestRequestedReviewerLogins} above; `null` on ANY
   * failure (matches the existing try/catch, never throws).
   */
  getChangeRequestRequestedReviewerLoginsGraphql(
    number: number,
  ): string[] | null;

  /**
   * change-requests. REST paginated `pulls/{pr}/files`, flattened to
   * `.filename` -- the file's CURRENT path only, never a renamed-away-from
   * `.previous_filename` (kurone-kito/idd-skill#2657, Codex review, PR
   * #2895, round 12). This is the general-purpose changed-file list other
   * consumers (CODEOWNERS resolution, required-reviewer pattern matching)
   * key their own path-based logic on; including a stale rename source
   * here once let a renamed-away file's OLD owner enter the same
   * any-owner-approved set as the destination path's owner, or introduce
   * an obsolete required reviewer. The self-referential-bootstrap-auto
   * trigger-file check and scope-overrun audit use the separate renamed-
   * from list; general consumers above must use current paths only.
   */
  listChangeRequestChangedFiles(number: number): string[];

  /**
   * change-requests. REST paginated `pulls/{pr}/files`, flattened to each
   * genuinely-renamed row's `.previous_filename` (excluded when it equals
   * `.filename`) -- deliberately separate from
   * {@link listChangeRequestChangedFiles} (kurone-kito/idd-skill#2657,
   * Codex review, PR #2895, round 12). A consumer matching changed files
   * against a committed allowlist of paths (the self-referential-
   * bootstrap-auto trigger-file check) must also recognize a renamed file
   * by its OLD path, or a rename-shaped checker repair away from an
   * allowlisted path recreates the exact self-referential deadlock that
   * mechanism exists to solve -- but that need is narrow to this one
   * consumer, not every general-purpose changed-file consumer (see the
   * other method's own doc comment for the CODEOWNERS-pollution incident
   * this split fixes).
   */
  listChangeRequestRenamedFromPaths(number: number): string[];

  /** change-requests. REST paginated `pulls/{pr}/commits`, raw passthrough. */
  listChangeRequestCommits(number: number): unknown[];

  /**
   * reviews-and-threads. Full-walk paginated GraphQL `reviewThreads` with
   * nested comment bodies/authors/timestamps -- see
   * {@link ProviderReviewThreadWithComments}'s doc comment for why this is
   * distinct from the minimal {@link listChangeRequestReviewThreads}.
   * Shared by `review-activity-snapshot.mts` and `pre-merge-readiness.mts`
   * (byte-identical query in both today).
   */
  listChangeRequestReviewThreadsWithComments(
    number: number,
  ): ProviderReviewThreadWithComments[];

  /**
   * reviews-and-threads. `merged-pr-feedback-sweep.mts`'s own distinct
   * full-walk paginated GraphQL `reviewThreads` query (selects `path`,
   * which the shared query above does not) -- see
   * {@link ProviderReviewThreadExtended}.
   */
  listChangeRequestReviewThreadsExtended(
    number: number,
  ): ProviderReviewThreadExtended[];

  /**
   * reviews-and-threads. `resolve-review-thread.mts`'s own distinct,
   * leaner full-walk paginated GraphQL `reviewThreads` query (thread node
   * id plus each comment's REST-numeric `databaseId` only, no body/author)
   * -- see {@link ProviderReviewThreadCommentIds}.
   */
  listChangeRequestReviewThreadCommentIds(
    number: number,
  ): ProviderReviewThreadCommentIds[];

  /**
   * reviews-and-threads. #3269: bounded batch fetch of GraphQL
   * `PullRequestReviewComment.userContentEdits` for the given comment node
   * ids ONLY, via `nodes(ids:)` -- never every thread comment. The two
   * merge-gate collectors (`pre-merge-readiness.mts`'s F2 evidence
   * collector and `advisory-convergence.mts`'s required-check collector)
   * scope `nodeIds` to advisory-bot thread comments whose `lastEditedAt`
   * postdates their thread's latest IDD disposition -- see
   * `protocol-helpers.mts`'s `selectAdvisoryThreadCommentIdsEditedAfterDisposition`.
   * `review-activity-snapshot.mts` (#3655) makes the same bounded call
   * through `review-thread-edit-histories.mts`. F4 `audit-pr-cleanup.mts`
   * (#3791) does too, and it passes `requireUneditedDisposition` so the
   * anchor must be explicitly unedited. The merged-PR sweep never calls
   * this method, so an edited thread comment keeps `updatedAt` dating
   * there.
   *
   * Returns one entry per requested id, `commentId` echoing it back.
   * `totalCount` is the comment's FULL edit-history size, which can exceed
   * `edits.length` when the fetched page did not reach the start of the
   * connection -- the caller (`resolveThreadCommentRevisionDatingOutcome`
   * in protocol-helpers.mts) MUST fail closed (treat the history as
   * unverifiable, keeping `updatedAt` dating) whenever `totalCount` does
   * not equal `edits.length`. `edits` is in the connection's own order
   * (newest edit first). A caller must sort by `editedAt` itself rather
   * than trust that order across different timestamps, and must break a
   * same-second tie (GitHub reports `editedAt` with one-second resolution)
   * by array position: among equal `editedAt` values the revision listed
   * earlier is the later one, so this newest-first order is what puts tied
   * revisions in their true chronological order (#3663;
   * `resolveThreadCommentRevisionDatingOutcome` applies this rule). A
   * missing/mismatched node in the response, or
   * any other transport failure, throws -- mirrors
   * `fetchLastEditedAtByNodeId`'s fail-fast contract (every requested id
   * was selected from an already-successful thread-comments read, so a
   * missing node here indicates a malformed response). There is no
   * partial-per-id failure mode; a caller that wants "no edit history
   * available" to degrade gracefully rather than throw must catch this
   * method's own failure (both merge-gate collectors do).
   */
  getReviewThreadCommentUserContentEdits(
    nodeIds: string[],
  ): ProviderReviewThreadCommentEditHistory[];

  /**
   * reviews-and-threads. Full-walk paginated GraphQL `comments(first:100)`
   * -- distinct transport/shape from
   * {@link ProviderPort.listWorkItemComments} (REST, different fields);
   * `merged-pr-feedback-sweep.mts`'s own query.
   */
  listChangeRequestGraphqlComments(number: number): ProviderGraphqlComment[];

  /**
   * reviews-and-threads. Full-walk paginated GraphQL `reviews(first:100)`
   * -- distinct transport/shape from {@link ProviderPort.listReviews}
   * (REST, different fields); `merged-pr-feedback-sweep.mts`'s own query.
   */
  listChangeRequestGraphqlReviews(number: number): ProviderGraphqlReview[];

  /**
   * branch-protection. `rules/branches/{ref}` -- see
   * {@link ProviderGovernanceReadOutcome}'s doc comment for the masked-404
   * rationale shared with {@link getBranchProtection} below (both
   * endpoints document only 200/404 per GitHub's REST reference, never
   * 403, per #1377's citations).
   */
  listBranchRules(
    owner: string,
    repo: string,
    ref: string,
  ): ProviderGovernanceReadOutcome<unknown[]>;

  /** branch-protection. `branches/{ref}/protection` -- see {@link listBranchRules}. */
  getBranchProtection(
    owner: string,
    repo: string,
    ref: string,
  ): ProviderGovernanceReadOutcome<unknown>;

  /**
   * branch-protection. Ruleset detail read at an ALREADY-RESOLVED absolute
   * API path (`repos/{owner}/{repo}/rulesets/{id}`, `orgs/{org}/rulesets/{id}`,
   * or `enterprises/{enterprise}/rulesets/{id}`) -- `pre-merge-readiness.mts`'s
   * `fetchBranchRulesets` resolves which scope applies itself (via
   * `resolveRulesetDetailPath`, protocol-helpers.mts) before fetching, so
   * this method takes the resolved path rather than an owner/repo/id triple
   * it would have to re-derive scope from. GitHub's reference documents only
   * 200/404/500 for this endpoint (no 403), the same masked-404 posture as
   * {@link listBranchRules}.
   */
  getRepositoryRulesetDetail(
    path: string,
  ): ProviderGovernanceReadOutcome<unknown>;

  /** checks. `actions/runs/{runId}` single-run read, raw passthrough.
   * `runId` is `string | number` (not just `number`): a GitHub Actions run
   * id can exceed `Number.MAX_SAFE_INTEGER`, so a caller holding the id as
   * a string must be able to pass it through without a lossy `Number()`
   * round-trip (#2267 regression, caught by
   * `ci-wait-policy.test.mts`'s "preserves a run id above
   * Number.MAX_SAFE_INTEGER exactly" case). */
  getWorkflowRun(owner: string, repo: string, runId: string | number): unknown;

  /**
   * checks, GraphQL. All LIVE check-run instances of ONE name on a commit,
   * each carrying its OWN check-suite-derived workflow FILE path
   * (`checkSuite.workflowRun.file.path`) instead of one derived by parsing
   * the check-run's own creator-settable `detailsUrl` and calling
   * {@link getWorkflowRun} on the parsed id -- kurone-kito/idd-skill#2926.
   * `checkSuite.workflowRun` is GitHub's own automatic check-suite-to-
   * workflow-run association: no `check_suite_id` parameter exists on
   * `POST .../check-runs` for a check-run's own creator to set directly
   * (confirmed via GitHub Staff response
   * <https://github.com/orgs/community/discussions/24616#discussioncomment-3244677>),
   * unlike `detailsUrl`, which is free text that creator fully controls.
   *
   * Residual, NOT closed by this method (documented at
   * `pre-merge-readiness.mts`'s call site, where it is handled by failing
   * closed rather than trusted): the SAME discussion thread (and
   * <https://github.com/ScaCap/action-surefire-report/issues/39>)
   * documents that GitHub's own check-suite assignment can still attach a
   * newly created check-run to the WRONG pre-existing suite when several
   * already exist for one commit, rather than to its own creating job's
   * suite -- so this method closes the trivially-exploitable free-text
   * `detailsUrl`-citation vector, not every conceivable misattribution.
   *
   * Returned in no particular guaranteed order (see
   * {@link ProviderCheckRunWorkflowPath}'s own doc comment for the
   * `detailsUrl`-correlation contract this implies for callers).
   */
  listCheckRunWorkflowPaths(
    owner: string,
    repo: string,
    headSha: string,
    checkName: string,
  ): ProviderCheckRunWorkflowPath[];

  /** checks. `actions/runs/{runId}/jobs` -- per-job/per-step status for a
   * single workflow run, raw passthrough. kurone-kito/idd-skill#2912:
   * {@link getWorkflowRun} alone proves a self-referential-bootstrap-auto
   * marker's cited run has the right path/head-sha/repository/event
   * shape, never that the run's OWN `idd-advisory-convergence-self-waiver`
   * job actually executed the step that posts the marker -- a forged
   * marker citing a real, unrelated run can satisfy every run-level
   * condition without having been posted by that run's own job. This lets
   * the consumer additionally verify that specific step's own recorded
   * `conclusion`/`started_at`/`completed_at`, closing that gap without
   * needing the run's log output. Same `string | number` `runId` type as
   * {@link getWorkflowRun}, for the same above-`Number.MAX_SAFE_INTEGER`
   * reason; no new `GITHUB_TOKEN` permission is required (this endpoint
   * shares the `actions: read` scope {@link getWorkflowRun} already
   * needs). */
  getWorkflowRunJobs(
    owner: string,
    repo: string,
    runId: string | number,
  ): unknown;

  /** checks. `actions/runs/{runId}/artifacts` -- the run-scoped Actions
   * artifacts a single workflow run uploaded, raw passthrough (name + id
   * only; small enough not to need `--paginate` -- a run legitimately
   * uploads at most a handful). kurone-kito/idd-skill#2912 (round 2):
   * `advisory-convergence.mts`'s self-referential-bootstrap-auto trust
   * chain reads this to recover the SET of issue-comment ids the cited
   * run's own trusted `idd-advisory-convergence-self-waiver` job attests
   * to having posted, encoded in each artifact's own `name` (never its
   * content, so no zip download/extraction is needed here -- listing
   * alone is enough). Artifacts are the correct binding primitive for
   * this specific purpose because they are scoped to the run that
   * uploaded them by the Actions runtime's own dedicated upload token,
   * never by the shared `GITHUB_TOKEN` `permissions:` surface every
   * OTHER resource this trust chain touches (issue comments, check
   * runs) is created and mutated through -- so a same-repository
   * `pull_request`-triggered workflow (untrusted, PR-controlled code)
   * cannot create, edit, or delete an artifact belonging to a different,
   * legitimate `pull_request_target` run no matter which `permissions:`
   * it self-grants, closing the comment-deletion gap a plain "no
   * duplicate marker currently visible" scan left open (see
   * `verifySelfReferentialBootstrapWaiverArtifactBinding`'s own doc
   * comment for the full exploit and residual). Same `string | number`
   * `runId` type as {@link getWorkflowRun}, for the same above-
   * `Number.MAX_SAFE_INTEGER` reason; no new `GITHUB_TOKEN` permission is
   * required -- this endpoint shares the `actions: read` scope
   * {@link getWorkflowRun} already needs, and uploading the artifact in
   * the posting job needs no `permissions:` entry at all (the Actions
   * runtime's upload token is separate from `GITHUB_TOKEN`). */
  listWorkflowRunArtifacts(
    owner: string,
    repo: string,
    runId: string | number,
  ): unknown;

  /** checks. `gh run list --workflow {name} --limit N --json
   * databaseId,conclusion,status,createdAt` -- distinct `gh run list`
   * shape, not a `gh api` call. */
  listWorkflowRuns(
    owner: string,
    repo: string,
    workflowName: string,
    limit: number,
  ): {
    /** `string`, not `number`: a `databaseId` above
     * `Number.MAX_SAFE_INTEGER` loses precision through `Number()` --
     * `ci-wait-policy.mts`'s sibling-exclusion compares this against a
     * string-valued `--run-id`, so a rounded id could wrongly stop
     * matching the current run (Codex review, PR #2429; matches
     * {@link getWorkflowRun}'s `runId` parameter, kept `string | number`
     * for the same reason). */
    id: string;
    conclusion: string | null;
    status: string;
    createdAt: string;
  }[];

  /**
   * change-requests. GraphQL `pullRequest(number){author{login __typename}}`
   * -- `advisory-convergence.mts`'s own minimal author-only query (its
   * `fetchPrAuthor`), distinct from every other author-carrying method here
   * (none else select `__typename`). `null` when the PR/author is absent.
   */
  getChangeRequestAuthor(number: number): ProviderChangeRequestAuthor | null;

  /**
   * reviews-and-threads. Same full-walk two-level pagination as
   * {@link listChangeRequestReviewThreadsWithComments}, but
   * `advisory-convergence.mts`'s own query also selects `author.__typename`
   * -- see {@link ProviderReviewThreadCommentWithAuthorType}.
   */
  listChangeRequestReviewThreadsWithAuthorType(
    number: number,
  ): ProviderReviewThreadWithAuthorType[];

  /**
   * reviews-and-threads. Paginated GraphQL `reviews(first:100)` plus a
   * once-per-call `commits(last:1){nodes{commit{committedDate}}}` sibling
   * field -- `review-clause.mts`'s own distinct query (shared by
   * `advisory-convergence.mts`, `pre-merge-readiness.mts`, and the
   * out-of-scope `rerun-advisory-convergence.mts` today), not unifiable
   * with {@link listChangeRequestGraphqlReviews} (different field set, no
   * head-commit-date sibling).
   */
  getChangeRequestReviewsWithHeadCommitDate(
    number: number,
  ): ProviderReviewsWithHeadCommitDate;

  /**
   * reviews-and-threads. kurone-kito/idd-skill#3253: the earliest GitHub-
   * recorded check-suite `createdAt` for the PR's current HEAD commit -- a
   * GitHub-observed anchor, unlike
   * {@link getChangeRequestReviewsWithHeadCommitDate}'s `headCommittedAt`,
   * which is committer-supplied metadata GitHub does not verify and that
   * can lag the actual push. A sibling method, not an extension of
   * {@link getChangeRequestReviewsWithHeadCommitDate}: the two are fetched
   * and consumed independently.
   *
   * Returns an empty string -- never throws -- when the queried commit's
   * own `oid` no longer matches the PR's live `headRefOid` (the HEAD moved
   * between reads), the commit has no check suite, the check-suite page
   * walk does not complete within a bounded page count, or the underlying
   * call fails for any reason. Every consumer already has a defined
   * fail-closed fallback for an unavailable anchor, so this degrades
   * instead of crashing its caller.
   */
  getChangeRequestHeadObservedAt(number: number): string;

  /** merge, write. `pr merge --merge --match-head-commit {headSha}` on the
   * port's own ambient repo. */
  mergeChangeRequest(number: number, headSha: string): string;

  /** merge, write. Same as {@link mergeChangeRequest} plus `--admin` --
   * separate method per the port's one-op-per-call-shape rule. */
  mergeChangeRequestAdmin(number: number, headSha: string): string;

  /**
   * capability declarations. Static list of what this adapter supports per
   * `provider-contract.mts` capability group -- no network call, no
   * per-repository variance. A caller feeds each declaration through
   * {@link evaluateProviderCapabilityOutcome} to decide `ok` / `fail_closed`
   * / `not_applicable` for that group. The GitHub adapter reports every
   * group supported; a future non-GitHub adapter without an equivalent
   * advisory reviewer would report `advisory-review` unsupported so
   * `advisory-convergence.mts` can resolve it `not_applicable` instead of
   * fail-closing (#2267 AC4).
   */
  listCapabilityDeclarations(): ProviderCapabilityDeclaration[];
}
