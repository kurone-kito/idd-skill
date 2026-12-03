#!/usr/bin/env node
// idd-generated-from: src/scripts/merged-pr-feedback-sweep.mts
//
// The scripts/merged-pr-feedback-sweep.mjs copy is generated from the .mts
// source named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.
//
// Read-only helper: scan MERGED PRs for unresolved / unaddressed advisory
// feedback (review threads still open, and non-IDD-agent comments / review
// bodies that never received a later IDD-agent disposition). It only DETECTS
// and prints JSON — no minimization, no posting, no issue creation. The
// output is the input an operator hands to the issue-authoring skill, which
// re-verifies each candidate against current `main` and drafts follow-ups.
//
// This is the recurring counterpart of the one-time audit in #910 and the
// chosen recovery path from #909 (advisory-wait stays Copilot-only).
//
// #4162: a date-window run also lists OPEN PRs that pass the read-only
// pre-merge readiness check but have not been merged, so an idle merge step
// shows up in the same summary. That section is read-only too: it runs the
// readiness collector in process and never merges, claims, or posts.
import {
  DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN,
  readAdvisoryPrimaryBotLogin,
} from './advisory-wait-policy.mts';
import { parseCliArgs } from './cli-args.mts';
import { classifyCopilotReviewBody } from './copilot-review-body.mts';
import type { HelperCliResult } from './helper-cli-runner.mts';
import {
  applyHelperCliOutcomeWhenDisabled,
  isHelperErrorEnvelopeEnabled,
  runHelperCli,
} from './helper-cli-runner.mts';
import type { ActivationResult } from './idd-activation.mts';
import { type IddConfig, loadIddConfig } from './idd-config.mts';
import { collectPreMergeReadiness } from './pre-merge-readiness.mts';
import {
  advisoryBotIdentityToken,
  classifyCommentEditState,
  classifyIddPrComment,
  DEFAULT_ADVISORY_BOT_LOGINS,
  dispositionNamesAdvisoryBot,
  extractCodeRabbitEmbeddedFindings,
  hasFreshDisposition,
  isAdvisoryNonReviewNotice,
  isCopilotReviewerLogin,
  isDependabotLabelsNote,
  isDispositionComment,
  isKnownReviewBot,
  isReviewSummaryComment,
  isTerminalAdvisoryNonReviewNotice,
  matchTrustedAdvisoryStickyDispositions,
  normalizeTrustedMarkerLogins,
  parseNonReviewNoticeDisposition,
  resolveAdvisoryBotLogins,
  resolveClosingIssueNumbersForClassifier,
  resolveTrustedMarkerActors,
} from './protocol-helpers.mts';
import {
  createGithubProviderAdapter,
  resolveCurrentGithubRepository,
} from './provider-adapter-github.mts';
import type { ProviderPort } from './provider-port.mts';
import {
  ackCoversSuppressedFindings,
  findLatestCopilotReviewIndex,
  type ReviewPayload,
  resolveLatestCopilotReviewClause,
} from './review-clause.mts';

// ---------------------------------------------------------------------------
// Types (the pure function's input/output — exported for tests)
// ---------------------------------------------------------------------------

interface AuthorRef {
  login?: string | null;
}

export interface SweepCommentInput {
  id?: string | number | null;
  body?: string | null;
  author?: AuthorRef | null;
  user?: AuthorRef | null;
  createdAt?: string | null;
  created_at?: string | null;
  updatedAt?: string | null;
  updated_at?: string | null;
  /** #3249: edited trust markers must not satisfy review acknowledgements. */
  lastEditedAt?: string | null;
  url?: string | null;
  html_url?: string | null;
}

export interface SweepReviewInput {
  body?: string | null;
  author?: AuthorRef | null;
  state?: string | null;
  submittedAt?: string | null;
  url?: string | null;
  /** kurone-kito/idd-skill#3259: the reviewed commit's oid
   * (`ProviderGraphqlReview.commitOid`) -- lets a trusted `review-ack:`
   * marker be bound to THIS specific review rather than the PR's current
   * HEAD, so an operator can acknowledge a thread-less primary-bot finding
   * (see {@link MergedPrSweepOptions.primaryBotLogin}) the same way
   * `idd-advisory-convergence`'s own Clause 1 already recognizes a
   * trusted ack. */
  commitOid?: string | null;
  /** GraphQL `comments.totalCount`; absent/null is incomplete evidence. */
  itemCount?: number | null;
  /** True only when the provider proved this review contains replies only. */
  replyOnly?: boolean;
}

export interface SweepThreadCommentInput {
  body?: string | null;
  author?: AuthorRef | null;
  createdAt?: string | null;
  updatedAt?: string | null;
  /** #3249: edited trust dispositions must not satisfy the gate. */
  lastEditedAt?: string | null;
  url?: string | null;
}

export interface SweepThreadInput {
  id?: string | null;
  isResolved?: boolean | null;
  path?: string | null;
  comments?: { nodes?: SweepThreadCommentInput[] | null } | null;
}

export interface MergedPrInput {
  number: number;
  mergedAt?: string | null;
  mergeCommit?: string | null;
  /** The reviewed feature-branch head, distinct from `mergeCommit`. */
  headRefOid?: string | null;
  threads?: SweepThreadInput[] | null;
  comments?: SweepCommentInput[] | null;
  reviews?: SweepReviewInput[] | null;
}

export interface MergedPrSweepOptions {
  trustedMarkerActors: string[];
  advisoryBotLogins: string[];
  iddAgentLogins: string[];
  /** kurone-kito/idd-skill#3259: the primary advisory bot whose thread-less
   * review-body findings (`classifyCopilotReviewBody`) this sweep also
   * surfaces -- the same login `idd-advisory-convergence`'s Clause 1 names
   * via `advisoryWait.primaryBotLogin` / `readAdvisoryPrimaryBotLogin`.
   * Optional and defaults to {@link DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN}
   * (Copilot) when absent or blank, matching that same default. */
  primaryBotLogin?: string;
}

export interface SweepThreadFinding {
  url: string | null;
  author: string | null;
  advisoryBot: boolean;
  path: string | null;
  bodyExcerpt: string;
  dispositioned: boolean;
}

export interface SweepCommentFinding {
  url: string | null;
  author: string | null;
  advisoryBot: boolean;
  kind: 'comment' | 'review';
  bodyExcerpt: string;
}

export interface SweepPrFinding {
  number: number;
  mergedAt: string | null;
  mergeCommit: string | null;
  unresolvedThreads: SweepThreadFinding[];
  unaddressedComments: SweepCommentFinding[];
}

export interface MergedPrSweepSummary {
  prCount: number;
  flaggedPrCount: number;
  unresolvedThreadCount: number;
  unaddressedCommentCount: number;
}

export interface MergedPrSweepResult {
  prs: SweepPrFinding[];
  summary: MergedPrSweepSummary;
}

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

function authorLogin(
  node:
    | { author?: AuthorRef | null; user?: AuthorRef | null }
    | null
    | undefined,
): string {
  return String(node?.author?.login ?? node?.user?.login ?? '')
    .trim()
    .toLowerCase();
}

// Prefer the edited (`updatedAt`) timestamp over the created one so an
// IDD disposition or a reviewer comment edited after posting is ordered by
// when it last changed — matching protocol-helpers' freshness semantics and
// avoiding a false-positive "unaddressed" finding for an edited disposition.
function commentTimestamp(node: SweepCommentInput): string | null {
  return (
    node.updatedAt ??
    node.updated_at ??
    node.createdAt ??
    node.created_at ??
    null
  );
}

function commentIdentifier(
  node: SweepCommentInput,
  inputIndex: number,
): string {
  const explicit = String(node.id ?? '').trim();
  if (explicit) {
    return explicit;
  }
  const url = String(node.url ?? node.html_url ?? '');
  return /#issuecomment-(\d+)$/.exec(url)?.[1] ?? `sweep-comment-${inputIndex}`;
}

function excerpt(body: string | null | undefined, max = 160): string {
  const flat = String(body ?? '')
    .replace(/\s+/g, ' ')
    .trim();
  return flat.length > max ? `${flat.slice(0, max - 1)}…` : flat;
}

function isLaterThan(a: string | null, b: string | null): boolean {
  if (!a || !b) {
    return false;
  }
  const ta = Date.parse(a);
  const tb = Date.parse(b);
  if (Number.isNaN(ta) || Number.isNaN(tb)) {
    return false;
  }
  return ta > tb;
}

function maxTimestamp(values: (string | null)[]): string | null {
  let best: string | null = null;
  for (const value of values) {
    if (value && (best === null || isLaterThan(value, best))) {
      best = value;
    }
  }
  return best;
}

const GITHUB_ACTIONS_BOT_LOGIN = 'github-actions[bot]';
const COMMIT_OID_PATTERN = /^[0-9a-f]{40}$/i;

function normalizedVerifiedCommitOid(value: string | null | undefined): string {
  const normalized = String(value ?? '')
    .trim()
    .toLowerCase();
  return COMMIT_OID_PATTERN.test(normalized) ? normalized : '';
}

// #3267 (Copilot review, PR #3437): this account must not receive the
// blanket IDD-author exclusion. Callers may list it in iddAgentLogins
// (the CLI defaults that set from trusted marker actors), but only the
// narrow classifyIddPrComment shapes are bookkeeping. A general
// operational prefix from either REST or GraphQL login stays review feedback.
function isBlanketIddAuthor(
  login: string,
  isIdd: (login: string) => boolean,
): boolean {
  if (
    advisoryBotIdentityToken(login) ===
    advisoryBotIdentityToken(GITHUB_ACTIONS_BOT_LOGIN)
  ) {
    return false;
  }
  return isIdd(login);
}

function isDispositionBody(body: string | null | undefined): boolean {
  const trimmed = String(body ?? '').trimStart();
  return (
    isDispositionComment({ body }) ||
    trimmed.startsWith('**Awaiting maintainer decision**')
  );
}

// Normalize a comma-separated login list; returns null when empty so callers
// can fall through to the next source in their precedence chain.
function resolveLoginList(value: string): string[] | null {
  const tokens = value
    .split(',')
    .map((token) => token.trim())
    .filter(Boolean);
  return tokens.length > 0 ? normalizeTrustedMarkerLogins(tokens) : null;
}

// IDD bookkeeping comments are not reviewer feedback (kurone-kito/idd-skill#3267:
// routed through the shared `classifyIddPrComment` instead of the former
// unconditional `body.startsWith('<!-- idd-')` short-circuit, which dropped
// EVERY `<!-- idd-…` -shaped comment regardless of author -- an untrusted
// look-alike now surfaces as feedback instead of being silently swallowed,
// while a trusted actor's operational marker, live-status digest (any of
// its three forms), or the CI-posted cleanup-evidence marker still counts
// as bookkeeping, matching every other consumer's rule).
function isIddBookkeeping(
  body: string | null | undefined,
  author: string,
  trustedMarkerLogins: string[],
  iddAgentLogins: string[],
): boolean {
  return (
    classifyIddPrComment(
      { body, author: { login: author } },
      { trustedMarkerLogins, iddAgentLogins },
    ) === 'idd-operational'
  );
}

// ---------------------------------------------------------------------------
// Pure sweep builder (the testable core — no network)
// ---------------------------------------------------------------------------

export function buildMergedPrFeedbackSweep(
  prs: MergedPrInput[],
  options: MergedPrSweepOptions,
): MergedPrSweepResult {
  const idd = new Set(
    options.iddAgentLogins.map((login) => login.toLowerCase()),
  );
  const advisory = new Set(
    options.advisoryBotLogins.map((login) => login.toLowerCase()),
  );
  // Distinct from `advisory` above: E6 (disposition-non-review-notices.mts)
  // gates its summary-walkthrough auto-acceptance on membership in the
  // *configured* `advisoryBotLogins` set alone (identity-token compared, so
  // `coderabbitai` and `coderabbitai[bot]` collapse to the same entry) --
  // never on the broader `isKnownReviewBot` recognition `advisory` folds in
  // here. A repo that deliberately configures advisoryBotLogins to omit
  // CodeRabbit (e.g. a Codex-only advisory policy) makes E6 leave a
  // CodeRabbit summary undispositioned; matching that exactly (not
  // `isKnownReviewBot`, which would keep recognizing CodeRabbit regardless of
  // that config) is what keeps the sweep's summary exclusion from disagreeing
  // with E6 in that configuration.
  const advisoryIdentities = new Set(
    options.advisoryBotLogins.map(advisoryBotIdentityToken),
  );
  const isIdd = (login: string): boolean => idd.has(login);
  const isAdvisoryBot = (login: string): boolean =>
    isKnownReviewBot(login) || advisory.has(login);
  const isConfiguredAdvisoryBotIdentity = (login: string): boolean =>
    advisoryIdentities.has(advisoryBotIdentityToken(login));
  // #3259: a normalized (trimmed, lower-cased) trusted-logins ARRAY --
  // `hasTrustedReviewAckAfter` (protocol-helpers.mts) needs the list itself,
  // not a membership test. #3267: also reused by `isIddBookkeeping` below via
  // `classifyIddPrComment`.
  const trustedMarkerLoginsForAck = normalizeTrustedMarkerLogins(
    options.trustedMarkerActors,
  );
  // #3267: `classifyIddPrComment` (via `isIddBookkeeping` below) also needs
  // the raw iddAgentLogins array, not just the `isIdd` membership predicate.
  const iddAgentLoginsForBookkeeping = normalizeTrustedMarkerLogins(
    options.iddAgentLogins,
  );
  // #3259: defaults to Copilot exactly like `isCopilotReviewerLogin`'s own
  // `primaryBotLogin` parameter normalizes an absent/blank configured value,
  // so the two stay in agreement.
  const primaryBotLogin =
    String(options.primaryBotLogin ?? '')
      .trim()
      .toLowerCase() || DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN;

  const findings: SweepPrFinding[] = [];
  for (const pr of prs) {
    const unresolvedThreads = collectUnresolvedThreads(
      pr.threads ?? [],
      isIdd,
      isAdvisoryBot,
    );
    const unaddressedComments = collectUnaddressedComments(
      pr.comments ?? [],
      pr.reviews ?? [],
      pr.threads ?? [],
      pr.headRefOid,
      isIdd,
      isAdvisoryBot,
      isConfiguredAdvisoryBotIdentity,
      options.advisoryBotLogins,
      primaryBotLogin,
      trustedMarkerLoginsForAck,
      iddAgentLoginsForBookkeeping,
    );
    if (unresolvedThreads.length === 0 && unaddressedComments.length === 0) {
      continue;
    }
    findings.push({
      number: pr.number,
      mergedAt: pr.mergedAt ?? null,
      mergeCommit: pr.mergeCommit ?? null,
      unresolvedThreads,
      unaddressedComments,
    });
  }

  return {
    prs: findings,
    summary: {
      prCount: prs.length,
      flaggedPrCount: findings.length,
      unresolvedThreadCount: findings.reduce(
        (total, pr) => total + pr.unresolvedThreads.length,
        0,
      ),
      unaddressedCommentCount: findings.reduce(
        (total, pr) => total + pr.unaddressedComments.length,
        0,
      ),
    },
  };
}

// Title of the one open issue that the weekly summary workflow creates or
// updates (issue #4161). The workflow's job env sets the same value, and its
// test asserts that the two match.
// audit:ignore-dead-export: the workflow's job env and its contract test share this title; the script itself never reads it
export const WEEKLY_SWEEP_ISSUE_TITLE = 'Merged-PR feedback sweep (weekly)';

// Not-work footer of the weekly summary issue (issues #4283 and #4308). The
// report is a status summary, not a work item, so it carries the score footer
// the issue-authoring contract defines (a rule, the visible line, and the
// hidden marker) with a score of 1.
//
// The footer routes the report away from autopilot only while
// `autopilotSuitability.floor` is above 1 (the policy schema allows 1 through
// 5; the default is 3) and `autopilotSuitability.enabled` is not `false`,
// because Discover ignores the score when the kill switch is off. Outside those
// conditions the footer does not skip the report, and an attended run does not
// skip below-floor issues at all. While the report carries the blocked-by-human
// label the weekly workflow applies (it hard-codes the default name), that
// label is the guard that holds at any floor and in every mode, since Discover
// stops claims on the label itself.
const WEEKLY_SWEEP_SUITABILITY_SCORE = 1;
const WEEKLY_SWEEP_NOT_WORK_FOOTER = [
  '---',
  '',
  `_Autopilot suitability: ${WEEKLY_SWEEP_SUITABILITY_SCORE} / 5 -- higher is more autopilot-suitable;`,
  'below the configured floor is human-oriented._',
  '',
  `<!-- idd-skill-autopilot-suitability: ${WEEKLY_SWEEP_SUITABILITY_SCORE} -->`,
].join('\n');

export interface WeeklySweepBodyOptions {
  /** The merged-since date the scan enumerated from, or null for an explicit PR list. */
  sinceDate: string | null;
  /** The enumeration cap (--limit) the scan ran with, or null when no cap applies. */
  scanLimit: number | null;
  /** How many pull requests the enumeration returned, before merged-state filtering. */
  enumeratedCount: number;
  /** The UTC date of the run (YYYY-MM-DD). Passed in, so the renderer stays pure. */
  generatedOn: string;
}

/**
 * Build the renderer's options from the sweep's own inputs. An explicit PR
 * list has no enumeration cap, so the cap is null there.
 */
export function buildWeeklyBodyOptions(input: {
  usingExplicitPrs: boolean;
  limit: number;
  sinceDate: string | null;
  enumeratedCount: number;
  generatedOn: string;
}): WeeklySweepBodyOptions {
  return {
    sinceDate: input.sinceDate,
    scanLimit: input.usingExplicitPrs ? null : input.limit,
    enumeratedCount: input.enumeratedCount,
    generatedOn: input.generatedOn,
  };
}

function pluralize(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? '' : 's'}`;
}

/**
 * Render the body of the weekly summary issue from a sweep result. The
 * function is pure (no network, no clock). The body carries only numbers,
 * dates, and counts, plus a fixed score footer, and never comment text, so no
 * user-written content reaches the issue. Pull requests are written as
 * "PR 1234", never "#1234", so the body adds no cross-reference event to
 * them. The body ends with the not-work footer (issues #4283 and #4308), the
 * contract's visible line and hidden marker, which keeps autopilot runs from
 * claiming the report while the floor is above its score and the suitability
 * system is enabled.
 */
export function renderWeeklySweepIssueBody(
  result: MergedPrSweepResult,
  options: WeeklySweepBodyOptions,
): string {
  const scope = options.sinceDate
    ? `merged since ${options.sinceDate}`
    : 'in the scanned set';
  const asOf = `as of ${options.generatedOn} (UTC)`;
  const { prCount, flaggedPrCount } = result.summary;
  const lines: string[] = [];
  if (result.prs.length === 0) {
    lines.push(
      prCount === 0
        ? `None are open ${asOf}: the scan found no pull request ${scope}.`
        : `None are open ${asOf}: none of the ${pluralize(prCount, 'pull request')} ${scope} has unresolved review threads or unaddressed comments.`,
    );
  } else {
    lines.push(
      `Open feedback ${asOf}: ${flaggedPrCount} of ${pluralize(prCount, 'pull request')} ${scope} with unresolved review threads or unaddressed comments.`,
    );
  }
  if (
    options.scanLimit !== null &&
    options.enumeratedCount >= options.scanLimit
  ) {
    lines.push(
      `The scan reached its limit of ${options.scanLimit} pull requests, so some merges in the window may not have been checked.`,
    );
  }
  if (result.prs.length > 0) {
    lines.push('');
    for (const pr of result.prs) {
      const merged =
        pr.mergedAt && /^\d{4}-\d{2}-\d{2}/.test(pr.mergedAt)
          ? ` (merged ${pr.mergedAt.slice(0, 10)})`
          : '';
      lines.push(
        `- PR ${pr.number}${merged}: ${pluralize(pr.unresolvedThreads.length, 'unresolved review thread')}, ${pluralize(pr.unaddressedComments.length, 'unaddressed comment')}.`,
      );
    }
  }
  return `${lines.join('\n')}\n\n${WEEKLY_SWEEP_NOT_WORK_FOOTER}\n`;
}

function collectUnresolvedThreads(
  threads: SweepThreadInput[],
  isIdd: (login: string) => boolean,
  isAdvisoryBot: (login: string) => boolean,
): SweepThreadFinding[] {
  const out: SweepThreadFinding[] = [];
  for (const thread of threads) {
    // Only threads left open at merge time.
    if (thread.isResolved !== false) {
      continue;
    }
    const nodes = thread.comments?.nodes ?? [];
    const origin = nodes[0];
    const originAuthor = authorLogin(origin);
    // A thread the IDD agent itself opened is not reviewer feedback.
    if (originAuthor && isBlanketIddAuthor(originAuthor, isIdd)) {
      continue;
    }
    out.push({
      url: origin?.url ?? null,
      author: originAuthor || null,
      advisoryBot: isAdvisoryBot(originAuthor),
      path: thread.path ?? null,
      bodyExcerpt: excerpt(origin?.body),
      // `hasFreshDisposition` recognizes Accepted/Rejected; OR-in an IDD
      // `**Awaiting maintainer decision**` reply so AMD threads match the
      // comment-path disposition handling.
      dispositioned:
        hasFreshDisposition(
          { isResolved: thread.isResolved, comments: thread.comments },
          { isDispositionAuthor: isIdd },
        ) || threadHasIddAmd(thread, isIdd),
    });
  }
  return out;
}

function threadHasIddAmd(
  thread: SweepThreadInput,
  isIdd: (login: string) => boolean,
): boolean {
  return (thread.comments?.nodes ?? []).some(
    (comment) =>
      isIdd(authorLogin(comment)) &&
      String(comment.body ?? '')
        .trimStart()
        .startsWith('**Awaiting maintainer decision**') &&
      classifyCommentEditState(comment) === 'unedited',
  );
}

// #2194: GitHub embeds a review finding directly in the review `body` field
// (never as a separate review thread or regular comment) when the finding
// targets a line the diff-hunk view cannot host -- CodeRabbit's stable
// `<summary>⚠️ Outside diff range comments (N)</summary>` heading. A
// non-`CHANGES_REQUESTED` review carrying such a block still holds a real
// finding this sweep must not miss. `N === 0` (or an absent block) is an
// ordinary walkthrough/summary review with nothing outside the diff, not a
// finding.
const OUTSIDE_DIFF_RANGE_COMMENTS_RE =
  /<summary>\s*⚠️\s*Outside diff range comments\s*\((\d+)\)\s*<\/summary>/;

function hasOutsideDiffRangeFindings(reviewBody: string): boolean {
  const match = OUTSIDE_DIFF_RANGE_COMMENTS_RE.exec(reviewBody);
  if (!match) {
    return false;
  }
  const count = Number.parseInt(match[1], 10);
  return Number.isFinite(count) && count >= 1;
}

function collectUnaddressedComments(
  comments: SweepCommentInput[],
  reviews: SweepReviewInput[],
  threads: SweepThreadInput[],
  headRefOid: string | null | undefined,
  isIdd: (login: string) => boolean,
  isAdvisoryBot: (login: string) => boolean,
  isConfiguredAdvisoryBotIdentity: (login: string) => boolean,
  advisoryBotLogins: string[],
  primaryBotLogin: string,
  trustedMarkerLoginsForAck: string[],
  iddAgentLoginsForBookkeeping: string[],
): SweepCommentFinding[] {
  const normalizedComments = comments.map((comment, inputIndex) => ({
    id: commentIdentifier(comment, inputIndex),
    authorLogin: authorLogin(comment),
    body: String(comment.body ?? ''),
    activityAt: commentTimestamp(comment) ?? '',
    sortedIndex: inputIndex,
    lastEditedAt: comment.lastEditedAt,
  }));
  const matchedDispositionIndexes = new Set<number>();
  const dispositionedStickyIndexes = matchTrustedAdvisoryStickyDispositions(
    normalizedComments,
    new Set(advisoryBotLogins.map((login) => login.toLowerCase())),
    new Set(trustedMarkerLoginsForAck),
    new Set(iddAgentLoginsForBookkeeping),
    null,
    {
      allowIddAgentNoticeDisposition: true,
      requireUneditedNotice: true,
      requireConfiguredAdvisoryBotLogin: true,
      requireNoticeSourceCommentId: true,
      matchedDispositionIndexes,
    },
  );
  // #4181: the sticky matcher above credits an unedited notice without
  // looking at its body. A notice that embeds review findings is feedback
  // that a rejection does not address, so drop it from the credited set here
  // as well (Copilot review on PR #4205).
  for (const stickyIndex of dispositionedStickyIndexes) {
    const body = normalizedComments[stickyIndex]?.body ?? '';
    if (
      isAdvisoryNonReviewNotice(body) &&
      extractCodeRabbitEmbeddedFindings(body).length > 0
    ) {
      dispositionedStickyIndexes.delete(stickyIndex);
    }
  }

  // #4181: a trusted rejection that names a notice by its comment id still
  // addresses that notice. The sticky matcher above only credits an unedited
  // notice, but CodeRabbit edits its rate-limit summary in place, so a notice
  // that was rejected and then edited stayed counted although the rejection
  // names it. Index every unedited trusted or IDD-agent non-review rejection
  // by the comment id it names as its source.
  const rejectionsBySourceId = new Map<string, number[]>();
  const trustedAckLogins = new Set(trustedMarkerLoginsForAck);
  const iddAckLogins = new Set(iddAgentLoginsForBookkeeping);
  for (const [commentIndex, comment] of normalizedComments.entries()) {
    if (
      (trustedAckLogins.has(comment.authorLogin) ||
        iddAckLogins.has(comment.authorLogin)) &&
      classifyCommentEditState({ lastEditedAt: comment.lastEditedAt }) ===
        'unedited'
    ) {
      const source = parseNonReviewNoticeDisposition(comment.body);
      if (source) {
        const list = rejectionsBySourceId.get(source.sourceCommentId) ?? [];
        list.push(commentIndex);
        rejectionsBySourceId.set(source.sourceCommentId, list);
      }
    }
  }
  // A notice is credited only when a rejection names it and that rejection
  // names the notice's own advisory bot, and only while the notice body is
  // still a terminal advisory non-review notice. A notice whose body embeds
  // review findings (the Nitpick and Outside-diff sections of
  // extractCodeRabbitEmbeddedFindings) is never credited, so those findings
  // stay counted. Inline findings land as review threads, which the sweep
  // reports separately. The crediting rejections are marked consumed, so a
  // trusted non-IDD rejection is not surfaced on its own.
  const creditedNoticeIndexes = new Set<number>();
  const creditedRejectionIndexes = new Set<number>();
  for (const [commentIndex, comment] of comments.entries()) {
    const rejections =
      rejectionsBySourceId.get(normalizedComments[commentIndex].id) ?? [];
    if (
      rejections.length === 0 ||
      !isConfiguredAdvisoryBotIdentity(authorLogin(comment)) ||
      !isTerminalAdvisoryNonReviewNotice(comment.body) ||
      extractCodeRabbitEmbeddedFindings(comment.body).length > 0
    ) {
      continue;
    }
    const named = rejections.filter((rejectionIndex) =>
      dispositionNamesAdvisoryBot(
        normalizedComments[rejectionIndex].body,
        authorLogin(comment),
      ),
    );
    if (named.length > 0) {
      creditedNoticeIndexes.add(commentIndex);
      for (const rejectionIndex of named) {
        creditedRejectionIndexes.add(rejectionIndex);
      }
    }
  }

  // A non-IDD item counts as addressed only when a later IDD-agent
  // *disposition* (Accepted / Rejected / Awaiting maintainer decision)
  // exists — markers and plain replies do not address feedback. IDD
  // dispositions can land either as a top-level PR comment or as a reply
  // inside a review thread (the protocol treats thread dispositions as
  // first-class), so fold both timestamp sources into `latestDispositionAt`.
  const latestDispositionAt = maxTimestamp([
    ...comments
      .filter(
        (comment) =>
          isIdd(authorLogin(comment)) &&
          classifyCommentEditState(comment) === 'unedited' &&
          isDispositionBody(comment.body),
      )
      .map(commentTimestamp),
    ...threads.flatMap((thread) =>
      (thread.comments?.nodes ?? [])
        .filter(
          (comment) =>
            isIdd(authorLogin(comment)) &&
            classifyCommentEditState(comment) === 'unedited' &&
            isDispositionBody(comment.body),
        )
        .map((comment) => comment.updatedAt ?? comment.createdAt ?? null),
    ),
  ]);

  const out: SweepCommentFinding[] = [];

  // #3564: keep the merged-PR sweep on the same absolute-latest selector as
  // advisory convergence. A valid effective head and complete review count
  // are required before a clean primary review may supersede history; every
  // missing or malformed field therefore leaves historical findings visible.
  const reviewPayloads: ReviewPayload[] = reviews.map((review) => ({
    author: { login: authorLogin(review) },
    submittedAt: review.submittedAt,
    commitId: review.commitOid,
    itemCount: review.itemCount,
    body: review.body,
    replyOnly: review.replyOnly,
  }));
  const latestPrimaryReviewIndex = findLatestCopilotReviewIndex(
    reviewPayloads,
    primaryBotLogin,
  );
  const effectiveHead = normalizedVerifiedCommitOid(headRefOid);
  const latestPrimaryClause = effectiveHead
    ? resolveLatestCopilotReviewClause(
        reviewPayloads,
        effectiveHead,
        primaryBotLogin,
      )
    : null;
  // A "wasn't able to review any files" decline is neither a review nor an
  // approval, so it cannot supersede earlier findings. It is not itself a
  // finding either, so it is not surfaced as feedback.
  const canSupersedeHistoricalPrimaryFindings =
    latestPrimaryClause?.satisfied === true &&
    latestPrimaryClause.bodyShape !== null &&
    latestPrimaryClause.bodyShape !== 'unrecognized' &&
    latestPrimaryClause.bodyShape !== 'decline-no-reviewable-files';

  for (const [commentIndex, comment] of comments.entries()) {
    const author = authorLogin(comment);
    // Only IDD-agent comments are excluded by author (their dispositions are
    // folded into `latestDispositionAt`); a non-IDD reviewer who opens a
    // comment with "**Rejected**" is still surfaced as feedback. A
    // missing/unknown author (deleted user / ghost comment) is surfaced with
    // `author: null` rather than dropped, to avoid a false negative.
    if (isBlanketIddAuthor(author, isIdd)) {
      continue;
    }
    // IDD bookkeeping is not feedback: a trusted operational-state marker,
    // digest, or the CI-posted cleanup-evidence marker.
    if (
      isIddBookkeeping(
        comment.body,
        author,
        trustedMarkerLoginsForAck,
        iddAgentLoginsForBookkeeping,
      )
    ) {
      continue;
    }
    // The CodeRabbit summary-walkthrough comment is auto-generated
    // boilerplate, not reviewer feedback: E6 (disposition-non-review-notices)
    // already auto-`**Accepted**`s it via this same single-sourced
    // `isReviewSummaryComment` classifier. Exclude it unconditionally here
    // too — the same tier as IDD bookkeeping, not gated on
    // `latestDispositionAt` — so the sweep and E6 classify it identically
    // instead of disagreeing (#1488). Two guards keep this narrow, matching
    // E6's own gate exactly (`disposition-non-review-notices.mts`):
    // - `isConfiguredAdvisoryBotIdentity(author)`: the marker is body-only
    //   (no author check baked in), so without this a non-advisory-bot
    //   author whose comment happens to start with the same literal
    //   HTML-comment text would be wrongly treated as inert boilerplate and
    //   dropped. Gated on the *configured* advisory-bot set specifically
    //   (not the broader `isAdvisoryBot` / `isKnownReviewBot` recognition)
    //   because that is what E6 itself gates on: a repo that configures
    //   `advisoryBotLogins` to omit CodeRabbit makes E6 leave a CodeRabbit
    //   summary undispositioned, and this exclusion must agree rather than
    //   still silently dropping it.
    // - `!isAdvisoryNonReviewNotice(comment.body)`: a CodeRabbit comment can
    //   carry both this summary marker and a rate/usage-limit notice; E6
    //   classifies that combination as a non-review notice (a `**Rejected**`
    //   disposition), never as a summary acceptance. Excluding it here
    //   before that classification would hide an undispositioned notice
    //   from the sweep, contrary to advisory non-review notices staying a
    //   genuine signal.
    if (
      isConfiguredAdvisoryBotIdentity(author) &&
      isReviewSummaryComment(comment.body) &&
      !isAdvisoryNonReviewNotice(comment.body)
    ) {
      continue;
    }
    // #5449: the Dependabot labels note carries no finding. Only this top-level
    // comment form is excluded; review threads are collected separately.
    if (isDependabotLabelsNote(author, comment.body)) {
      continue;
    }
    if (
      dispositionedStickyIndexes.has(commentIndex) ||
      matchedDispositionIndexes.has(commentIndex) ||
      creditedRejectionIndexes.has(commentIndex) ||
      creditedNoticeIndexes.has(commentIndex)
    ) {
      continue;
    }
    if (isLaterThan(latestDispositionAt, commentTimestamp(comment))) {
      continue;
    }
    out.push({
      url: comment.url ?? comment.html_url ?? null,
      author: author || null,
      advisoryBot: isAdvisoryBot(author),
      kind: 'comment',
      bodyExcerpt: excerpt(comment.body),
    });
  }

  for (let reviewIndex = 0; reviewIndex < reviews.length; reviewIndex += 1) {
    const review = reviews[reviewIndex];
    const author = authorLogin(review);
    // Same author rule as comments: exclude only explicit IDD agents; a
    // missing/unknown author is surfaced with `author: null`.
    if (isBlanketIddAuthor(author, isIdd)) {
      continue;
    }
    const isChangesRequested = review.state === 'CHANGES_REQUESTED';
    // #2194: a non-`CHANGES_REQUESTED` review is still surfaced when it is
    // from a *configured* advisory bot (matching the same narrower gate the
    // comment loop above uses, not the broader `isAdvisoryBot`) and its body
    // carries an outside-diff-range finding GitHub could not host as a
    // normal inline comment.
    const hasOutsideDiffRange =
      isConfiguredAdvisoryBotIdentity(author) &&
      hasOutsideDiffRangeFindings(String(review.body ?? ''));
    // #3259: GitHub Copilot's reviews are always `COMMENTED`, never
    // `CHANGES_REQUESTED`, so a thread-less finding embedded in the review
    // BODY (rather than posted as a separate review comment) never reaches
    // either rule above. Classify the body only for a review whose author
    // matches the configured primary bot (`isCopilotReviewerLogin`) --
    // classifying every review's body would be wasted work and could
    // misclassify an unrelated bot's own prose.
    const bodyClassification = isCopilotReviewerLogin(author, primaryBotLogin)
      ? classifyCopilotReviewBody(review.body)
      : null;
    const isPrimaryBotFinding =
      bodyClassification !== null &&
      (bodyClassification.suppressedCount > 0 ||
        (primaryBotLogin === DEFAULT_ADVISORY_PRIMARY_BOT_LOGIN &&
          bodyClassification.shape === 'unrecognized'));
    if (!isChangesRequested && !hasOutsideDiffRange && !isPrimaryBotFinding) {
      continue;
    }
    // A clean absolute-latest review only supersedes an earlier thread-less
    // primary-bot finding. CHANGES_REQUESTED and outside-diff findings keep
    // their existing disposition semantics, and a later dirty/unknown
    // primary review keeps every historical finding fail-closed.
    if (
      isPrimaryBotFinding &&
      !isChangesRequested &&
      !hasOutsideDiffRange &&
      canSupersedeHistoricalPrimaryFindings &&
      reviewIndex < latestPrimaryReviewIndex
    ) {
      continue;
    }
    // The pre-existing whole-PR disposition gate covers the two
    // pre-existing surfacing reasons above unchanged. It deliberately does
    // NOT gate the new primary-bot-finding reason (#3259): a thread-less
    // body-embedded finding has no discrete comment/thread an ordinary IDD
    // reply could disposition, which is why `review-ack:` exists as its own
    // dedicated mechanism (see the check below) rather than reusing this
    // one.
    if (
      (isChangesRequested || hasOutsideDiffRange) &&
      isLaterThan(latestDispositionAt, review.submittedAt ?? null)
    ) {
      continue;
    }
    // #3259: the new path's own escape hatch -- a trusted `review-ack:`
    // marker naming THIS review's own reviewed commit, posted after it.
    // Only applies when the primary-bot-finding reason is the SOLE reason
    // this review is a candidate; a review already surfaced via
    // CHANGES_REQUESTED / outside-diff-range keeps its pre-existing
    // (unrelated) behavior unchanged.
    if (
      isPrimaryBotFinding &&
      !isChangesRequested &&
      !hasOutsideDiffRange &&
      ackCoversSuppressedFindings({
        body: review.body,
        suppressedCount: bodyClassification?.suppressedCount ?? 0,
        comments,
        trustedMarkerLogins: trustedMarkerLoginsForAck,
        reviewSubmittedAt: review.submittedAt ?? '',
        commitSha: review.commitOid ?? '',
      })
    ) {
      continue;
    }
    out.push({
      url: review.url ?? null,
      author: author || null,
      advisoryBot: isAdvisoryBot(author),
      kind: 'review',
      bodyExcerpt: excerpt(review.body),
    });
  }

  return out;
}

// ---------------------------------------------------------------------------
// Open-and-ready section (#4162)
// ---------------------------------------------------------------------------

/** One open PR after its readiness check. */
export interface OpenPrReadinessEntry {
  number: number;
  title: string;
  url: string;
  /** When the PR was opened; `null` when the provider did not say. */
  createdAt: string | null;
  /** Only `true` lists the PR in the open-and-ready section. */
  ready: boolean;
}

/** One listed open-and-ready PR. */
export interface OpenReadyPrFinding {
  number: number;
  title: string;
  url: string;
  openedAt: string | null;
  /** Whole hours since `openedAt`; `null` when `openedAt` is unknown. */
  ageHours: number | null;
}

/** An open PR whose readiness could not be decided. */
export interface OpenPrUnchecked {
  number: number;
  reason: string;
}

const HOUR_MS = 60 * 60 * 1000;

/**
 * Keep only the open PRs whose readiness check returned `ready: true`, each
 * with how long it has been open. Not-ready PRs are left out: their blockers
 * already appear in the readiness output itself.
 */
export function buildOpenReadySection(
  entries: OpenPrReadinessEntry[],
  nowMs: number,
): OpenReadyPrFinding[] {
  return entries
    .filter((entry) => entry.ready === true)
    .map((entry) => {
      const openedMs = entry.createdAt ? Date.parse(entry.createdAt) : NaN;
      const ageHours =
        Number.isFinite(openedMs) && Number.isFinite(nowMs)
          ? Math.max(0, Math.floor((nowMs - openedMs) / HOUR_MS))
          : null;
      return {
        number: entry.number,
        title: entry.title,
        url: entry.url,
        openedAt: entry.createdAt ?? null,
        ageHours,
      };
    });
}

export const OPEN_READY_SECTION_HEADING = '## Open and ready, not merged';
export const OPEN_READY_SECTION_EMPTY_LINE =
  'No open pull request is ready and unmerged.';

// Keeps a pull request title from opening Markdown emphasis, a link, a code
// span, or an HTML tag inside the summary body.
function escapeMarkdownInline(text: string): string {
  return text.replace(/\s+/g, ' ').replace(/[\\`*_[\]<>|]/g, '\\$&');
}

/**
 * The open-and-ready section of the weekly summary body, as Markdown: the
 * heading, then one bullet per ready pull request with its age, or exactly
 * one line when none is ready. A non-zero unchecked count adds one trailing
 * line, since the section is then incomplete. The weekly summary body that
 * `--issue-body` prints (`renderWeeklySweepIssueBody`, issue #4161) does not
 * include it yet; the JSON output carries the same data as `openReadyPrs`.
 */
// audit:ignore-dead-export: no caller composes this section into the weekly summary body yet (renderWeeklySweepIssueBody, issue #4161); tests lock its output
export function renderOpenReadySection(
  openReadyPrs: OpenReadyPrFinding[],
  openReadyUncheckedPrs: OpenPrUnchecked[] = [],
): string {
  const lines = [OPEN_READY_SECTION_HEADING, ''];
  if (openReadyPrs.length === 0) {
    lines.push(OPEN_READY_SECTION_EMPTY_LINE);
  } else {
    for (const pr of openReadyPrs) {
      const age =
        pr.ageHours === null
          ? 'open for an unknown time'
          : `open ${pr.ageHours} h`;
      const label = pr.url ? `[#${pr.number}](${pr.url})` : `#${pr.number}`;
      lines.push(`- ${label} ${escapeMarkdownInline(pr.title)} (${age})`);
    }
  }
  if (openReadyUncheckedPrs.length > 0) {
    const numbers = openReadyUncheckedPrs.map((pr) => `#${pr.number}`);
    lines.push(
      '',
      `Readiness could not be checked for ${numbers.join(', ')}, so this section may be incomplete.`,
    );
  }
  return `${lines.join('\n')}\n`;
}

/** Runs the read-only readiness check for one argv and returns its
 * report. Only `ready`, `branchCurrency.mergeStateStatus`, and
 * `branchCurrency.mergeable` are read. */
export type OpenPrReadinessCheck = (argv: string[]) => unknown;

// The F2 readiness gates do not check the branch state that F1 checks
// first: `ready: true` can still come with a conflicting (DIRTY), blocked,
// unstable, still-computing, or draft head. List a PR only when its merge
// state also passes F1 (`resolveCallSiteRouting` in
// branch-conflict-state.mts): CLEAN, or BEHIND, which readiness itself
// already blocks when the base requires an up-to-date head. GitHub computes
// `mergeable` asynchronously, and the two states differ. For CLEAN, F1 waits
// for an UNKNOWN or missing `mergeable` to resolve. For BEHIND, F1 ignores
// `mergeable` and decides with a `git merge-tree` probe; it rejects
// CONFLICTING before either. The sweep cannot run that probe, so it requires
// MERGEABLE for BEHIND too, on purpose: a BEHIND head whose `mergeable` is
// still UNKNOWN is not listed.
const F1_PASSING_MERGE_STATES = new Set(['CLEAN', 'BEHIND']);

function isReadyReport(report: unknown): boolean {
  const record =
    report !== null && typeof report === 'object'
      ? (report as {
          ready?: unknown;
          branchCurrency?: {
            mergeStateStatus?: unknown;
            mergeable?: unknown;
          } | null;
        })
      : null;
  const mergeStateStatus = String(
    record?.branchCurrency?.mergeStateStatus ?? '',
  ).toUpperCase();
  const mergeable = String(
    record?.branchCurrency?.mergeable ?? '',
  ).toUpperCase();
  return (
    record?.ready === true &&
    F1_PASSING_MERGE_STATES.has(mergeStateStatus) &&
    mergeable === 'MERGEABLE'
  );
}

/** Parsed head branch: a non-issue name, an issue name, or unreadable. */
type HeadBranchIssue =
  | { kind: 'none' }
  | { kind: 'issue'; number: number }
  | { kind: 'malformed' };

/** Positive integer token with no leading zero, as in `issue/<token>-`. */
const HEAD_ISSUE_TOKEN_PATTERN = /^[1-9][0-9]*$/;

/**
 * Classify a pull request head branch for readiness argv selection. Only the
 * canonical lowercase `issue/` prefix, as in `check-stray-commit-closes.mts`,
 * takes the claim-bound route. A name that starts with `issue/` in another
 * ASCII letter case, or after leading whitespace, is `malformed`, not `none`:
 * a claimless check would skip the claim on it, so it stays unchecked
 * (#4734). A name that does not start with `issue/`, after optional leading
 * whitespace, in any ASCII letter case, such as `issues/12-x`, is an ordinary
 * no-issue branch. The token after the
 * canonical prefix, up to the first dash, must be a positive safe integer
 * without a leading zero. A missing, non-string, empty, or blank head name is also
 * `malformed`, not `none`: the GitHub adapter coerces an absent head name to
 * an empty string, and that must fail closed rather than read as a no-issue
 * branch.
 */
function classifyHeadBranch(headRefName: unknown): HeadBranchIssue {
  if (typeof headRefName !== 'string' || headRefName.trim() === '') {
    return { kind: 'malformed' };
  }
  if (!/^\s*issue\//i.test(headRefName)) {
    return { kind: 'none' };
  }
  if (!headRefName.startsWith('issue/')) {
    return { kind: 'malformed' };
  }
  const rest = headRefName.slice('issue/'.length);
  const dash = rest.indexOf('-');
  if (dash < 0) {
    return { kind: 'malformed' };
  }
  const token = rest.slice(0, dash);
  const value = Number(token);
  if (!HEAD_ISSUE_TOKEN_PATTERN.test(token) || !Number.isSafeInteger(value)) {
    return { kind: 'malformed' };
  }
  return { kind: 'issue', number: value };
}

/**
 * The readiness argv to try for one open PR, or `null` when its closing
 * references or head branch cannot be used. A PR that closes issues in this
 * repository is checked with each of them as `--claim-issue` in turn (the
 * claim may live on any one), and `--closing-issues` names the whole set
 * when there is more than one. References that are unreadable, or that
 * include any entry that is not a same-repository issue (another
 * repository's issue or a malformed entry, even next to a readable one),
 * give `null`: `--claimless` would refuse them, and checking only the
 * readable part would test an incomplete closing set. This is the
 * `resolveClosingIssueNumbersForClassifier` contract that pre-merge-readiness
 * itself applies.
 *
 * A PR that closes no issue depends on its head branch (#4734). An
 * `issue/<number>-...` branch is checked with `--claim-issue <number>`,
 * because GitHub can leave `closingIssuesReferences` empty for a claimed
 * issue branch on a non-default base (#4697); readiness then requires an
 * active claim on that issue and fails closed without one. Any other named
 * branch is a genuine no-issue pull request and is checked with
 * `--claimless`. A head branch that is missing or blank, or that starts with `issue/`
 * in another ASCII letter case (or after leading whitespace), or is the
 * canonical `issue/` form without a parseable issue number, gives `null`, since
 * no claim can be identified for it.
 */
export function openPrReadinessArgvCandidates(
  number: number,
  owner: string,
  repo: string,
  closingIssuesReferences: unknown,
  headRefName: unknown,
): string[][] | null {
  const base = ['--pr', String(number), '--owner', owner, '--repo', repo];
  const resolved = resolveClosingIssueNumbersForClassifier(
    closingIssuesReferences,
    owner,
    repo,
  );
  if (resolved === null) {
    return null;
  }
  if (resolved.length === 0) {
    const head = classifyHeadBranch(headRefName);
    if (head.kind === 'malformed') {
      return null;
    }
    if (head.kind === 'none') {
      return [[...base, '--claimless']];
    }
    return [[...base, '--claim-issue', String(head.number)]];
  }
  const issues = [...new Set(resolved)];
  if (issues.length === 1) {
    return [[...base, '--claim-issue', String(issues[0])]];
  }
  const closingSet = issues.join(',');
  return issues.map((issue) => [
    ...base,
    '--claim-issue',
    String(issue),
    '--closing-issues',
    closingSet,
  ]);
}

/**
 * The identity overrides given to this sweep, forwarded to every readiness
 * check so it recognizes the same trusted marker actors, advisory bots, and
 * IDD agent accounts as the merged-PR scan. Readiness reads the matching
 * environment variables and config itself, so only an explicit flag needs
 * forwarding; an empty flag is left out so readiness keeps its own default.
 */
export function openPrReadinessIdentityArgv(
  args: Pick<
    SweepArgs,
    'trustedMarkerLogins' | 'advisoryBotLogins' | 'iddAgentLogins'
  >,
): string[] {
  const argv: string[] = [];
  const pairs: [string, string][] = [
    ['--trusted-marker-logins', args.trustedMarkerLogins],
    ['--advisory-bot-logins', args.advisoryBotLogins],
    ['--idd-agent-logins', args.iddAgentLogins],
  ];
  for (const [flag, value] of pairs) {
    if (value.trim()) {
      argv.push(flag, value);
    }
  }
  return argv;
}

/**
 * Why `openPrReadinessArgvCandidates` gave `null`. Closing references are
 * the first cause, since they are read before the head branch. Otherwise a
 * head branch that is missing or blank, or is an `issue/` name that is not
 * canonical, is the cause (#4734), so the report names the field that failed.
 */
function openPrUncheckedReason(
  closingIssuesReferences: unknown,
  owner: string,
  repo: string,
): string {
  const resolved = resolveClosingIssueNumbersForClassifier(
    closingIssuesReferences,
    owner,
    repo,
  );
  if (resolved === null) {
    return 'closing issue references are unreadable or include an entry that is not an issue in this repository';
  }
  return 'head branch is missing or blank, or is an issue/ name that is not a canonical lowercase issue/<number>- branch, so its claimed issue cannot be identified';
}

/** The open PRs and their readiness verdicts. */
export interface OpenReadyCollection {
  openPrCount: number;
  entries: OpenPrReadinessEntry[];
  unchecked: OpenPrUnchecked[];
}

/**
 * Check every open PR with the read-only readiness collector. A failure on
 * one PR is recorded in `unchecked` rather than stopping the sweep, so a
 * stuck PR is never silently dropped. Reads only: no merge, claim, or post.
 */
export function collectOpenReadyPrs(
  port: ProviderPort,
  owner: string,
  repo: string,
  readiness: OpenPrReadinessCheck,
  identityArgv: string[] = [],
): OpenReadyCollection {
  const openPrs = port.listOpenChangeRequests();
  const entries: OpenPrReadinessEntry[] = [];
  const unchecked: OpenPrUnchecked[] = [];
  for (const pr of openPrs) {
    try {
      const view = port.getChangeRequestConvergenceView(pr.number);
      const candidates = openPrReadinessArgvCandidates(
        pr.number,
        owner,
        repo,
        view.closingIssuesReferences,
        view.headRefName,
      );
      if (candidates === null) {
        unchecked.push({
          number: pr.number,
          reason: openPrUncheckedReason(
            view.closingIssuesReferences,
            owner,
            repo,
          ),
        });
        continue;
      }
      // Each candidate is tried on its own: a failure on one claim issue
      // must not hide a ready result on another. The PR counts as
      // unchecked only when no candidate is ready and one of them failed.
      let ready = false;
      let firstFailure: unknown = null;
      for (const argv of candidates) {
        try {
          if (isReadyReport(readiness([...argv, ...identityArgv]))) {
            ready = true;
            break;
          }
        } catch (error) {
          firstFailure ??= error;
        }
      }
      if (!ready && firstFailure !== null) {
        throw firstFailure;
      }
      // Only a listed PR needs its age, so skip the extra read otherwise. A
      // failed read leaves the age unknown rather than dropping the PR.
      let createdAt: string | null = null;
      if (ready) {
        try {
          createdAt = port.getWorkItem(pr.number)?.createdAt ?? null;
        } catch {
          createdAt = null;
        }
      }
      entries.push({
        number: pr.number,
        title: pr.title,
        url: pr.url,
        createdAt,
        ready,
      });
    } catch (error) {
      unchecked.push({
        number: pr.number,
        reason: excerpt(error instanceof Error ? error.message : String(error)),
      });
    }
  }
  return { openPrCount: openPrs.length, entries, unchecked };
}

/**
 * The default readiness check: the same in-process collector the
 * `pre-merge-readiness` CLI runs, sharing this sweep's provider port. The
 * config and activation loaders are injectable for tests.
 */
export function createOpenPrReadiness(
  port: ProviderPort,
  loadTrustedConfig?: (
    owner: string,
    repo: string,
    ref: string,
  ) => IddConfig | null,
  resolveActivation?: (owner: string, repo: string) => ActivationResult | null,
): OpenPrReadinessCheck {
  return (argv) =>
    collectPreMergeReadiness(
      argv,
      () => port,
      loadTrustedConfig,
      resolveActivation,
    );
}

// ---------------------------------------------------------------------------
// CLI / I/O (driven in tests through runMergedPrFeedbackSweep with a fake
// provider port; the detection lives in the pure builders above)
// ---------------------------------------------------------------------------

export interface SweepArgs {
  since: string | null;
  days: number | null;
  prNumbers: number[];
  limit: number;
  owner: string;
  repo: string;
  trustedMarkerLogins: string;
  advisoryBotLogins: string;
  iddAgentLogins: string;
  issueBody: boolean;
  help: boolean;
}

// Flag-spec keys stay the dashed literal on purpose (never bare keys like
// `since:`): tests/flag-name-matrix.test.mts scans this file's *compiled*
// .mjs source text for quoted flag literals such as the --since spec key
// below. See cli-args.mts's module header for the full invariant. (This
// comment deliberately avoids writing that key inside matching quote
// marks, so it cannot itself satisfy the scan if the real key is ever
// renamed -- see #1446's PR description for why that matters.)
const MERGED_PR_FEEDBACK_SWEEP_FLAG_SPEC = {
  '--since': { type: 'string' },
  '--days': { type: 'string' },
  '--pr': { type: 'string', multiple: true },
  '--prs': { type: 'string', multiple: true },
  '--limit': { type: 'string', default: '100' },
  '--owner': { type: 'string', default: '' },
  '--repo': { type: 'string', default: '' },
  '--trusted-marker-logins': { type: 'string', default: '' },
  '--advisory-bot-logins': { type: 'string', default: '' },
  '--idd-agent-logins': { type: 'string', default: '' },
  '--issue-body': { type: 'boolean' },
  '--help': { type: 'boolean', short: 'h' },
} as const;

/**
 * Validate a canonical positive-integer token, preserving this file's
 * existing round-trip contract exactly: `Number.parseInt` must reproduce
 * the trimmed input byte-for-byte (rejects "5.5", leading zeros like
 * "05", and "5abc" alike) and the value must be >= 1.
 */
function parsePositiveIntToken(raw: string, label: string): number {
  const value = Number.parseInt(raw, 10);
  if (!Number.isFinite(value) || String(value) !== raw.trim() || value < 1) {
    throw new Error(`${label} expects a positive integer, got "${raw}"`);
  }
  return value;
}

/**
 * Walk `argv` and return every occurrence of the given long-flag literals
 * (e.g. `--pr`, `--prs`) in argv order, tagged with which flag matched and
 * its literal string value. `parseCliArgs` has already thrown on anything
 * malformed (a missing value, a flag-shaped value, an unknown flag) by the
 * time this runs, so this is a pure order-reconstruction pass over
 * already-validated input, not a second parse/validation pass. Covers
 * both the `--flag value` and `--flag=value` forms Node's `util.parseArgs`
 * itself accepts for a long option (#1450 review follow-up: grouping every
 * `--pr` occurrence before every `--prs` occurrence silently reordered
 * interleaved input, e.g. `--prs 1,2 --pr 3`).
 */
function collectOrderedOccurrences(
  argv: readonly string[],
  flagNames: readonly string[],
): { flag: string; value: string }[] {
  const occurrences: { flag: string; value: string }[] = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    const equalsIndex = token.indexOf('=');
    const bareFlag = equalsIndex === -1 ? token : token.slice(0, equalsIndex);
    if (!flagNames.includes(bareFlag)) {
      continue;
    }
    const value =
      equalsIndex === -1 ? argv[index + 1] : token.slice(equalsIndex + 1);
    occurrences.push({ flag: bareFlag, value });
  }
  return occurrences;
}

export function parseArgs(argv: string[]): SweepArgs {
  const { values, help } = parseCliArgs(
    argv,
    MERGED_PR_FEEDBACK_SWEEP_FLAG_SPEC,
  );

  // Distinct error message/validation shape preserved verbatim: each
  // comma-separated part is compared against its OWN trimmed self (not
  // the shared --pr/--days label), and the error embeds the untrimmed
  // part. Every --pr/--prs occurrence is now accumulated in argv order
  // (not just the last, and not grouped by flag name).
  const prNumbers = collectOrderedOccurrences(argv, ['--pr', '--prs']).flatMap(
    (occurrence) => {
      if (occurrence.flag === '--pr') {
        return [parsePositiveIntToken(occurrence.value, '--pr')];
      }
      return occurrence.value.split(',').map((part) => {
        const trimmed = part.trim();
        const value = Number.parseInt(trimmed, 10);
        if (!Number.isFinite(value) || String(value) !== trimmed || value < 1) {
          throw new Error(
            `--prs expects comma-separated positive integers, got "${part}"`,
          );
        }
        return value;
      });
    },
  );

  return {
    since: values.since === undefined ? null : (values.since as string),
    days:
      values.days === undefined
        ? null
        : parsePositiveIntToken(values.days as string, '--days'),
    prNumbers,
    limit: parsePositiveIntToken(values.limit as string, '--limit'),
    owner: values.owner as string,
    repo: values.repo as string,
    trustedMarkerLogins: values['trusted-marker-logins'] as string,
    advisoryBotLogins: values['advisory-bot-logins'] as string,
    iddAgentLogins: values['idd-agent-logins'] as string,
    issueBody: Boolean(values['issue-body']),
    help,
  };
}

function printHelp(): void {
  process.stdout.write(`Usage:
  node scripts/merged-pr-feedback-sweep.mjs [--since <ISO8601-date>] [--days <n>] [--pr <number> ...] [--prs <n1,n2,...>] [--limit <n>] [--owner <owner>] [--repo <repo>] [--trusted-marker-logins <login1,login2>] [--advisory-bot-logins <login1,login2>] [--idd-agent-logins <login1,login2>] [--issue-body] [--help]

Read-only: scans merged PRs for unresolved/unaddressed advisory feedback and
prints JSON, or with --issue-body the weekly summary issue body as Markdown.
No minimization, no posting, no issue creation.

A date-window JSON run (--since/--days, or neither --pr nor --prs) also lists
open PRs whose read-only pre-merge readiness check reports ready: true
(openReadyPrs, with each PR's age). It never merges, claims, or posts. An
explicit --pr/--prs run skips that section (null), and --issue-body does not
include it.
`);
}

// Resolve the merged-since cutoff from --since and/or --days. When both are
// supplied the later (more recent) cutoff wins, narrowing the window to the
// intersection of the two; --since is validated as an ISO8601 date.
function resolveSinceDate(args: SweepArgs): string | null {
  const candidates: { iso: string; ms: number }[] = [];
  if (args.since) {
    const ms = Date.parse(args.since);
    if (Number.isNaN(ms)) {
      throw new Error(`--since expects an ISO8601 date, got "${args.since}"`);
    }
    candidates.push({ iso: args.since, ms });
  }
  if (args.days && args.days > 0) {
    const cutoffMs = Date.now() - args.days * 24 * 60 * 60 * 1000;
    candidates.push({
      iso: new Date(cutoffMs).toISOString().slice(0, 10),
      ms: cutoffMs,
    });
  }
  if (candidates.length === 0) {
    return null;
  }
  return candidates.reduce((later, next) => (next.ms > later.ms ? next : later))
    .iso;
}

interface MergedPrListItem {
  number: number;
  mergedAt?: string | null;
}

function listMergedPrNumbers(
  port: ProviderPort,
  sinceDate: string | null,
  limit: number,
): MergedPrListItem[] {
  return port.listMergedChangeRequests(limit, sinceDate);
}

function fetchMergedPr(
  port: ProviderPort,
  number: number,
): MergedPrInput | null {
  const meta = port.getMergedChangeRequestMeta(number);
  if (!meta?.merged) {
    return null;
  }
  return {
    number: meta.number,
    mergedAt: meta.mergedAt,
    mergeCommit: meta.mergeCommitOid,
    headRefOid: meta.headRefOid,
    comments: port.listChangeRequestGraphqlComments(number).map((comment) => ({
      id: /#issuecomment-(\d+)$/.exec(comment.url)?.[1] ?? null,
      body: comment.body,
      url: comment.url,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
      author: { login: comment.authorLogin },
      // #3249: carried through so `hasTrustedReviewAckAfter` can require
      // `unedited` -- `listChangeRequestGraphqlComments` always populates
      // this field.
      lastEditedAt: comment.lastEditedAt,
    })),
    reviews: port.listChangeRequestGraphqlReviews(number).map((review) => ({
      body: review.body,
      url: review.url,
      state: review.state,
      submittedAt: review.submittedAt,
      author: { login: review.authorLogin },
      commitOid: review.commitOid,
      itemCount: review.commentCount,
      replyOnly: review.replyOnly,
    })),
    threads: port
      .listChangeRequestReviewThreadsExtended(number)
      .map((thread) => ({
        isResolved: thread.isResolved,
        path: thread.path,
        comments: {
          nodes: thread.comments.map((comment) => ({
            body: comment.body,
            url: comment.url ?? null,
            createdAt: comment.createdAt,
            updatedAt: comment.updatedAt,
            author: { login: comment.authorLogin },
            // #3249: carried through so `hasFreshDisposition` can require
            // `unedited` -- `listChangeRequestReviewThreadsExtended`
            // always populates this field.
            lastEditedAt: comment.lastEditedAt,
          })),
        },
      })),
  };
}

/** What {@link runMergedPrFeedbackSweep} needs besides the parsed args. */
export interface SweepRunDeps {
  port: ProviderPort;
  owner: string;
  repo: string;
  /** The clock for open-PR ages, read once by the caller. */
  nowMs: number;
  /** Defaults to {@link createOpenPrReadiness} over `port`. */
  readiness?: OpenPrReadinessCheck;
}

/**
 * The merged-PR scan that both outputs share: the JSON report and the
 * `--issue-body` weekly summary body (issue #4161). Reads only.
 */
export function collectMergedPrSweep(args: SweepArgs, port: ProviderPort) {
  const iddConfig = loadIddConfig();

  const { actors: trustedMarkerActors } = resolveTrustedMarkerActors({
    flagValue: args.trustedMarkerLogins,
    envValue: process.env.IDD_TRUSTED_MARKER_ACTORS,
    config: iddConfig,
  });
  const resolvedAdvisoryBotLogins = resolveAdvisoryBotLogins({
    flagValue: args.advisoryBotLogins,
    envValue: process.env.IDD_ADVISORY_BOT_LOGINS,
    config: iddConfig,
  }).logins;
  const advisoryBotLogins =
    resolvedAdvisoryBotLogins.length > 0
      ? resolvedAdvisoryBotLogins
      : DEFAULT_ADVISORY_BOT_LOGINS;
  // The IDD agent accounts whose comments are treated as dispositions and
  // whose own comments are not feedback. Distinct from trusted-marker actors:
  // a human maintainer can be a trusted-marker actor whose review feedback we
  // still want to surface. Defaults to the trusted-marker actors (the agent
  // posts under that identity in this repo); override with --idd-agent-logins
  // or IDD_AGENT_LOGINS when the agent runs under a separate account.
  const iddAgentLogins =
    resolveLoginList(args.iddAgentLogins) ??
    resolveLoginList(process.env.IDD_AGENT_LOGINS ?? '') ??
    trustedMarkerActors;
  // #3259: the primary advisory bot whose thread-less review-body findings
  // this sweep also surfaces -- no dedicated CLI flag; resolved the same
  // way `idd-advisory-convergence`'s own Clause 1 does, defaulting to
  // Copilot.
  const primaryBotLogin = readAdvisoryPrimaryBotLogin();

  // --since/--days only drive the merged-PR enumeration; when explicit PR
  // numbers are given they are unused, so resolve and report the window as
  // null rather than implying the run was time-filtered.
  const usingExplicitPrs = args.prNumbers.length > 0;
  const sinceDate = usingExplicitPrs ? null : resolveSinceDate(args);
  const targets = usingExplicitPrs
    ? args.prNumbers.map((number) => ({ number }))
    : listMergedPrNumbers(port, sinceDate, args.limit);

  const prs: MergedPrInput[] = [];
  for (const target of targets) {
    const pr = fetchMergedPr(port, target.number);
    if (pr) {
      prs.push(pr);
    }
  }

  const result = buildMergedPrFeedbackSweep(prs, {
    trustedMarkerActors,
    advisoryBotLogins,
    iddAgentLogins,
    primaryBotLogin,
  });

  return {
    result,
    trustedMarkerActors,
    advisoryBotLogins,
    iddAgentLogins,
    primaryBotLogin,
    usingExplicitPrs,
    sinceDate,
    enumeratedCount: targets.length,
  };
}

/**
 * Run the whole sweep against a provider port and return the JSON report
 * `main()` prints. Reads only: it never merges, claims, or posts.
 */
export function runMergedPrFeedbackSweep(args: SweepArgs, deps: SweepRunDeps) {
  const { port, owner, repo } = deps;
  const {
    result,
    trustedMarkerActors,
    advisoryBotLogins,
    iddAgentLogins,
    primaryBotLogin,
    usingExplicitPrs,
    sinceDate,
  } = collectMergedPrSweep(args, port);

  // #4162: the open-and-ready section belongs to the periodic date-window
  // summary. An explicit --pr/--prs run is a targeted merged-PR recheck, so
  // it skips the per-open-PR readiness checks and reports the section as
  // null. The merged-PR listing above runs first, so a transport failure
  // still surfaces from the same call it always did.
  const openReady = usingExplicitPrs
    ? null
    : collectOpenReadyPrs(
        port,
        owner,
        repo,
        deps.readiness ?? createOpenPrReadiness(port),
        openPrReadinessIdentityArgv(args),
      );
  const openReadyPrs = openReady
    ? buildOpenReadySection(openReady.entries, deps.nowMs)
    : null;

  return {
    sweepWindow: {
      since: sinceDate,
      days: usingExplicitPrs ? null : args.days,
      explicitPrs: usingExplicitPrs ? args.prNumbers : null,
      prCount: result.summary.prCount,
    },
    trustedMarkerActors,
    advisoryBotLogins,
    iddAgentLogins,
    primaryBotLogin,
    prs: result.prs,
    openReadyPrs,
    openReadyUncheckedPrs: openReady ? openReady.unchecked : null,
    summary: {
      ...result.summary,
      openPrCount: openReady ? openReady.openPrCount : null,
      openReadyPrCount: openReadyPrs ? openReadyPrs.length : null,
      openReadyUncheckedCount: openReady ? openReady.unchecked.length : null,
    },
  };
}

/** The sweep report as printed: two-space JSON, so an empty section is the
 * single line `"openReadyPrs": []`. */
export function renderMergedPrSweepOutput(
  report: ReturnType<typeof runMergedPrFeedbackSweep>,
): string {
  return `${JSON.stringify(report, null, 2)}\n`;
}

function main(): HelperCliResult {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printHelp();
    process.exit(0);
  }
  const currentRepo =
    args.owner && args.repo ? null : resolveCurrentGithubRepository();
  const owner = args.owner || currentRepo?.owner || '';
  const repo = args.repo || currentRepo?.repo || '';
  const port = createGithubProviderAdapter(owner, repo);

  // #4161: --issue-body prints the weekly summary issue body and nothing
  // else. It runs only the merged-PR scan, so the summary publish path makes
  // no open-PR readiness reads.
  if (args.issueBody) {
    const scan = collectMergedPrSweep(args, port);
    process.stdout.write(
      renderWeeklySweepIssueBody(
        scan.result,
        buildWeeklyBodyOptions({
          usingExplicitPrs: scan.usingExplicitPrs,
          limit: args.limit,
          sinceDate: scan.sinceDate,
          enumeratedCount: scan.enumeratedCount,
          generatedOn: new Date().toISOString().slice(0, 10),
        }),
      ),
    );
    return 0;
  }

  process.stdout.write(
    renderMergedPrSweepOutput(
      runMergedPrFeedbackSweep(args, {
        port,
        owner,
        repo,
        nowMs: Date.now(),
      }),
    ),
  );
  return 0;
}

if (import.meta.main) {
  if (isHelperErrorEnvelopeEnabled()) {
    runHelperCli('merged-pr-feedback-sweep', main);
  } else {
    applyHelperCliOutcomeWhenDisabled(main());
  }
}
