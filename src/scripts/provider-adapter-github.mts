// idd-generated-from: src/scripts/provider-adapter-github.mts
//
// The scripts/provider-adapter-github.mjs copy is generated from the .mts
// source named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.
//
// GitHub implementation of `provider-port.mts` (#2266). Every method here
// is a 1:1 transport swap for an existing call shape found in the 11 files
// this issue migrates -- see the issue's B2 plan for the research this is
// built from. `gh` invocation is an implementation detail of this module;
// domain helpers never see it.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import type { GhTextOptions } from './gh-exec.mts';
import {
  GH_TEXT_LOOP_OPTIONS,
  GH_TEXT_LOOP_TIMEOUT_OPTIONS,
  ghApiJson,
  ghBytesUnbounded,
  resolveViewerLogin as ghExecResolveViewerLogin,
  ghText,
  ghTextAsync,
  ghTextUnbounded,
  readGithubRepoDefaultBranch,
  resolveGhApiHostname,
  resolveGhOwnerRepo,
  withBoundedRetry,
} from './gh-exec.mts';
import {
  classifyInaccessibleIssueLookup,
  deriveGhHttpStatus,
  ghErrorText,
} from './gh-http-status.mts';
import {
  findOwnLoadControlRefusal,
  isNotDispatchedRefusal,
  preserveLoadControlRefusal,
} from './github-api-refusal.mts';
import {
  PROVIDER_CAPABILITY_GROUPS,
  type ProviderCapabilityDeclaration,
  type ProviderError,
  type ProviderErrorCategory,
  type ProviderRepositoryLocator,
} from './provider-contract.mts';
import type {
  ProviderChangeRequestAuthor,
  ProviderChangeRequestBranchAndChecks,
  ProviderChangeRequestConvergenceView,
  ProviderChangeRequestHeadShaAndAuthor,
  ProviderChangeRequestOutcome,
  ProviderChangeRequestReadinessSnapshot,
  ProviderChangeRequestState,
  ProviderChangeRequestSummary,
  ProviderCheckRunWorkflowPath,
  ProviderClosingPullRequestsPage,
  ProviderCollaboratorPermissionResult,
  ProviderComment,
  ProviderConnectedPrEvent,
  ProviderGovernanceReadOutcome,
  ProviderGraphqlComment,
  ProviderGraphqlReview,
  ProviderMergedChangeRequestMeta,
  ProviderMergedChangeRequestSummary,
  ProviderPort,
  ProviderPostedComment,
  ProviderRequiredCheck,
  ProviderRequiredChecksSummary,
  ProviderReviewsWithHeadCommitDate,
  ProviderReviewThreadCommentEdit,
  ProviderReviewThreadCommentEditHistory,
  ProviderReviewThreadCommentIds,
  ProviderReviewThreadExtended,
  ProviderReviewThreadWithAuthorType,
  ProviderReviewThreadWithComments,
  ProviderTimelineEvent,
  ProviderTraversalIssueLookup,
  ProviderUserContentEdit,
  ProviderWorkItem,
  RepositoryFileBytesOutcome,
} from './provider-port.mts';

/**
 * GitHub's search API returns at most 1000 results for a single query, so a
 * search that returns this many hits may be truncated. Callers pass it as
 * `searchOpenWorkItems`'s `limit` and treat a result of this length as
 * incomplete (`discover-roadmap-graph.mts`'s root loader warns on it;
 * `pre-merge-readiness.mts`'s deferred-follow-up check fails closed on it,
 * #3624). Exported so both read the same value instead of two literals.
 */
export const GH_SEARCH_RESULT_CAP = 1000;

/**
 * Output buffer for a strict `searchOpenWorkItems` (#3624). `execFileSync`'s
 * 1 MiB default is far too small for a search that returns every open marked
 * issue's body repository-wide: an overflow would make the strict search
 * throw on every invocation and stall every merge with an unverified gate.
 * 64 MiB covers the 1000-result cap at the largest issue body GitHub allows;
 * anything larger still throws and reads as unverified, never as zero hits.
 */
const STRICT_SEARCH_MAX_BUFFER = 64 * 1024 * 1024;

/**
 * `--hostname` args to splice into a hand-built `['api', 'graphql', ...]`
 * array right after `'graphql'`, matching `gh-exec.mts`'s `ghGraphql`/
 * `ghApiJson` (#1962) -- this file's raw GraphQL call sites build their own
 * args (see `fetchReviewThreadsGeneric`'s doc comment for why: a tight-loop
 * stdin hazard, #1396) rather than routing through that shared helper, so
 * each site must resolve the GHES host itself instead of always defaulting
 * to github.com (Copilot review, PR #2429).
 */
function graphqlHostnameArgs(): string[] {
  const hostname = resolveGhApiHostname();
  return hostname ? ['--hostname', hostname] : [];
}

/** Raw REST issue-payload fields this adapter reads, GitHub-shaped. */
interface RawIssue {
  number?: unknown;
  title?: unknown;
  body?: unknown;
  state?: unknown;
  labels?: unknown;
  url?: unknown;
  html_url?: unknown;
  milestone?: unknown;
  user?: unknown;
  author_association?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

function statusToCategory(status: number | null): ProviderErrorCategory {
  if (status === 401) return 'authentication';
  if (status === 403) return 'authorization';
  if (status === 404) return 'not-found';
  if (status === 429) return 'rate-limited';
  if (status === 409) return 'conflict';
  if (status !== null && status >= 400 && status < 500) return 'validation';
  if (status !== null && status >= 500) return 'unavailable';
  return 'unknown';
}

/**
 * Wraps a raw gh-exec failure into an `Error` that also carries
 * {@link ProviderError}'s fields as own properties, for a port method
 * documented to throw a typed `ProviderError` on non-404 failure (only
 * {@link getWorkItem} today -- see its doc comment in provider-port.mts).
 * `ProviderError` itself is a plain data interface, not an `Error`
 * subclass, so the thrown value must still be a real `Error` (preserving
 * a stack trace and `instanceof Error` checks elsewhere) that also
 * satisfies the interface, rather than throwing a bare object (Copilot
 * review, #2400).
 */
function toProviderError(error: unknown): Error & ProviderError {
  const status = deriveGhHttpStatus(error);
  const stderr = String(
    (error as { stderr?: unknown } | null)?.stderr ?? '',
  ).trim();
  const message =
    stderr || (error instanceof Error ? error.message : String(error));
  const wrapped = new Error(message) as Error & ProviderError;
  wrapped.category = statusToCategory(status);
  wrapped.cause = error;
  // #3586: a refused read is still a refusal to whoever reads the wrapper.
  return preserveLoadControlRefusal(wrapped, error);
}

/**
 * Copy the failure evidence a caller may need to classify a rebuilt error
 * (#3598): the failed process's own `stderr`/`stdout` text, its `code`, and
 * its `killed` flag. A wrapper here rebuilds the error as a plain `Error`
 * from a message, which would drop the timeout and rate-limit evidence the
 * discovery recovery path reads. Each value is defined as an own,
 * non-enumerable property (never as `cause`, which would change how Node
 * prints an uncaught error), only when the original carries a value of the
 * expected type and the wrapper does not already hold one.
 */
function preserveTransportEvidence<T extends Error>(
  wrapper: T,
  original: unknown,
): T {
  const source = original as Record<string, unknown> | null;
  const evidence: Record<string, unknown> = {};
  for (const key of ['stderr', 'stdout', 'code'] as const) {
    if (typeof source?.[key] === 'string') {
      evidence[key] = source[key];
    }
  }
  if (typeof source?.killed === 'boolean') {
    evidence.killed = source.killed;
  }
  for (const [key, value] of Object.entries(evidence)) {
    if (!Object.hasOwn(wrapper, key)) {
      Object.defineProperty(wrapper, key, {
        value,
        enumerable: false,
        configurable: true,
        writable: true,
      });
    }
  }
  // The rebuilt error is still a gh command failure, so it keeps the tag the
  // classifier reads. An untagged original gains nothing. An original that
  // carries its own load-control refusal is not copied: a refusal is rethrown
  // as notDispatched, never rebuilt as a plain transport error (#3945).
  if (
    source?.ghCommand === true &&
    findOwnLoadControlRefusal(source) === undefined &&
    !Object.hasOwn(wrapper, 'ghCommand')
  ) {
    Object.defineProperty(wrapper, 'ghCommand', {
      value: true,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  return wrapper;
}

/**
 * Evidence for a GraphQL `errors[]` body that arrived with a successful exit
 * (#3598): the messages as stderr-style text, and the error types only as a
 * minimal GraphQL body, so the discovery classifier can recognize a
 * `RATE_LIMITED` type whose message carries no rate-limit wording, without
 * ever holding the response's `data`.
 */
function graphqlErrorEvidence(errors: unknown[]): {
  stderr: string;
  stdout: string;
} {
  const entries = errors as ({ type?: unknown; message?: unknown } | null)[];
  return {
    stderr: entries
      .map((entry) => String(entry?.message ?? ''))
      .filter(Boolean)
      .join('; ')
      .slice(0, 200),
    stdout: JSON.stringify({
      errors: entries.map((entry) =>
        typeof entry?.type === 'string' ? { type: entry.type } : {},
      ),
    }),
  };
}

/**
 * #2267: throw when a GraphQL response carries top-level `errors`, so a bad
 * PR/repo/auth or any server-side GraphQL failure fails fast with a clear
 * message instead of being silently read as an empty result -- ported
 * verbatim from `resolve-review-thread.mts`'s pre-migration
 * `assertNoGraphqlErrors` (its own review-thread queries relied on this;
 * every other GraphQL-backed port method here shares the same choke point
 * now via {@link fetchReviewThreadsGeneric}'s `runQuery`).
 */
function assertNoGraphqlErrors(payload: unknown, context: string): void {
  const errors = (payload as { errors?: { message?: unknown }[] } | null)
    ?.errors;
  if (Array.isArray(errors) && errors.length > 0) {
    throw new Error(
      `${context} failed: ${errors
        .map((entry) => String(entry.message ?? ''))
        .filter(Boolean)
        .join('; ')
        .slice(0, 200)}`,
    );
  }
}

/**
 * #3246: map a raw GraphQL `lastEditedAt` field value onto
 * {@link ProviderComment.lastEditedAt}'s three-state contract. Used by
 * every ALREADY-GraphQL comment query (review threads,
 * `listChangeRequestGraphqlComments`) that selects this field
 * unconditionally -- `undefined` here means the field came back missing,
 * empty, or unparseable on an otherwise-successful response, never a
 * transport failure (a failed call throws before this runs).
 */
function mapLastEditedAt(raw: unknown): string | null | undefined {
  if (raw === null) {
    return null;
  }
  if (
    typeof raw === 'string' &&
    raw.trim() !== '' &&
    !Number.isNaN(Date.parse(raw))
  ) {
    return raw;
  }
  return undefined;
}

/**
 * #5016: statuses a chunk's `gh api graphql` call retries. Each is a gateway
 * error that a moment later can succeed; every other status (a 4xx, an
 * unknown one) and a failure with no derivable status fails at once.
 */
const FETCH_LAST_EDITED_AT_RETRYABLE_STATUSES: ReadonlySet<number> = new Set([
  502, 503, 504,
]);
/** #5016: total `gh api graphql` attempts per chunk (the first plus two). */
const FETCH_LAST_EDITED_AT_TOTAL_ATTEMPTS = 3;
/** #5016: base sleep between attempts; attempt `n` sleeps `n` times this. */
const FETCH_LAST_EDITED_AT_BASE_DELAY_MS = 200;

/**
 * #5016: run one chunk's `gh api graphql` call, retrying a transient 502,
 * 503, or 504 up to {@link FETCH_LAST_EDITED_AT_TOTAL_ATTEMPTS} attempts in
 * total. Only the call itself is retried: the caller parses and validates
 * the returned text on the first attempt, so a GraphQL error payload or a
 * malformed node still fails at once. After the last failed attempt the last
 * error is rethrown unchanged, so a persistent outage still fails the audit.
 * Synchronous (via {@link sleepSync}) because {@link fetchLastEditedAtByNodeId}
 * is synchronous, the same reason `withBoundedRetry` is not used here.
 */
function ghApiGraphqlChunkWithRetry(
  ghTextFn: typeof ghText,
  apiArgs: string[],
): string {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return ghTextFn(apiArgs, GH_TEXT_LOOP_OPTIONS);
    } catch (error) {
      const status = deriveGhHttpStatus(error);
      if (
        attempt >= FETCH_LAST_EDITED_AT_TOTAL_ATTEMPTS ||
        status === null ||
        !FETCH_LAST_EDITED_AT_RETRYABLE_STATUSES.has(status)
      ) {
        throw error;
      }
      sleepSync(FETCH_LAST_EDITED_AT_BASE_DELAY_MS * attempt);
    }
  }
}

/**
 * #3246: batch-resolve GraphQL `IssueComment.lastEditedAt` for the given
 * comment node ids via `nodes(ids:)`, chunked to 100 ids per request
 * (matching this file's own `first:100` page-size convention). Kept for
 * callers that already hold REST rows and only need edit timestamps
 * (`external-check-waiver.mts`, which predates the #2266 provider-port
 * migration and still calls `gh` directly for its own REST comment read
 * needing `html_url`/`url`, fields {@link ProviderComment} does not
 * carry, plus the other direct `gh` comment readers). The port's own
 * `includeEditState` reads no longer use this helper: they page a
 * GraphQL `comments` connection that selects `lastEditedAt` itself
 * (#3590) instead of REST plus this enrichment.
 *
 * Every requested id must resolve to a well-formed `IssueComment` node
 * with a three-state-contract-valid `lastEditedAt`
 * (`null`/parseable-timestamp): a missing, mismatched, or malformed node
 * throws rather than silently reporting 'unknown' for a caller that
 * explicitly opted in and needs a definitive answer -- mirrors this
 * file's other GraphQL methods' fail-fast-on-malformed-page contract.
 *
 * #5016: each chunk's `gh api graphql` call retries a transient 502, 503,
 * or 504 (see {@link ghApiGraphqlChunkWithRetry}); every other failure,
 * and every malformed response, still fails on the first attempt.
 */
export function fetchLastEditedAtByNodeId(
  ghTextFn: typeof ghText,
  nodeIds: string[],
): Map<string, string | null> {
  const result = new Map<string, string | null>();
  if (nodeIds.length === 0) {
    return result;
  }
  const query = `query($ids:[ID!]!){
  nodes(ids:$ids) {
    id
    ... on IssueComment { lastEditedAt }
    ... on PullRequestReviewComment { lastEditedAt }
  }
}`;
  const chunkSize = 100;
  for (let start = 0; start < nodeIds.length; start += chunkSize) {
    const chunk = nodeIds.slice(start, start + chunkSize);
    const apiArgs = [
      'api',
      'graphql',
      ...graphqlHostnameArgs(),
      '-f',
      `query=${query}`,
      ...chunk.flatMap((id) => ['-f', `ids[]=${id}`]),
    ];
    const parsed = JSON.parse(ghApiGraphqlChunkWithRetry(ghTextFn, apiArgs));
    assertNoGraphqlErrors(parsed, 'fetchLastEditedAtByNodeId');
    const nodes = (parsed as { data?: { nodes?: unknown[] } })?.data?.nodes;
    if (!Array.isArray(nodes) || nodes.length !== chunk.length) {
      throw new Error(
        `fetchLastEditedAtByNodeId: expected ${chunk.length} node(s), got ${
          Array.isArray(nodes) ? nodes.length : 'none'
        }`,
      );
    }
    nodes.forEach((node, index) => {
      const expectedId = chunk[index];
      const typed = node as { id?: unknown; lastEditedAt?: unknown } | null;
      if (typed == null || String(typed.id ?? '') !== expectedId) {
        throw new Error(
          `fetchLastEditedAtByNodeId: node ${expectedId} missing or mismatched in response`,
        );
      }
      const mapped = mapLastEditedAt(typed.lastEditedAt);
      if (mapped === undefined) {
        throw new Error(
          `fetchLastEditedAtByNodeId: node ${expectedId} has a missing/unparseable lastEditedAt`,
        );
      }
      result.set(expectedId, mapped);
    });
  }
  return result;
}

/**
 * Most distinct pull requests one {@link ProviderPort.getMergedChangeRequestMetaBatch}
 * call asks for (kurone-kito/idd-skill#5122): each is one aliased field of a
 * single GraphQL query, so the bound keeps the query and its cost small.
 */
const MERGED_CHANGE_REQUEST_META_BATCH_LIMIT = 25;

/** Page size for both the GraphQL edit-evidence collection and the plain
 * REST comment reads (#3590). */
const WORK_ITEM_COMMENT_PAGE_SIZE = 100;

const WORK_ITEM_COMMENT_NODE_FIELDS =
  'id databaseId body createdAt updatedAt lastEditedAt author { login __typename }';

type WorkItemCommentSide = 'issue' | 'pullRequest';

/** A comment-page failure. `retryable` is true only for a transport or
 * parse failure of the same protocol. Schema, capability, and malformed
 * evidence failures are not retried and never fall back to REST. */
class WorkItemCommentReadError extends Error {
  readonly retryable: boolean;

  constructor(message: string, retryable = false) {
    super(message);
    this.name = 'WorkItemCommentReadError';
    this.retryable = retryable;
  }
}

function isRetryableWorkItemCommentError(error: unknown): boolean {
  return !(error instanceof WorkItemCommentReadError) || error.retryable;
}

/** GraphQL `Bot.login` omits the REST `[bot]` suffix (`github-actions`
 * versus `github-actions[bot]`). Append it only for a real Bot so a
 * same-named user account is left unchanged. */
function normalizeGraphqlAuthorLogin(
  author: { login?: unknown; __typename?: unknown } | null | undefined,
): string {
  const login = typeof author?.login === 'string' ? author.login : '';
  if (
    author?.__typename === 'Bot' &&
    login !== '' &&
    !login.toLowerCase().endsWith('[bot]')
  ) {
    return `${login}[bot]`;
  }
  return login;
}

interface MappedWorkItemComment {
  id: number;
  nodeId: string;
  body: string;
  createdAt: string;
  updatedAt: string;
  authorLogin: string;
  lastEditedAt: string | null;
}

function mapWorkItemGraphqlComment(
  node: unknown,
  label: string,
): MappedWorkItemComment {
  if (node === null || typeof node !== 'object') {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: ${label} returned a non-object comment node`,
    );
  }
  const record = node as {
    id?: unknown;
    databaseId?: unknown;
    body?: unknown;
    createdAt?: unknown;
    updatedAt?: unknown;
    lastEditedAt?: unknown;
    author?: { login?: unknown; __typename?: unknown } | null;
  };
  const databaseId = record.databaseId;
  if (
    typeof databaseId !== 'number' ||
    !Number.isInteger(databaseId) ||
    databaseId <= 0
  ) {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: ${label} comment is missing a positive integer databaseId`,
    );
  }
  const nodeId = typeof record.id === 'string' ? record.id : '';
  if (nodeId === '') {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: comment #${databaseId} on ${label} is missing a node id`,
    );
  }
  if (typeof record.body !== 'string') {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: comment #${databaseId} on ${label} is missing a string body`,
    );
  }
  const createdAt = record.createdAt;
  if (typeof createdAt !== 'string' || Number.isNaN(Date.parse(createdAt))) {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: comment #${databaseId} on ${label} has a missing or unparseable createdAt`,
    );
  }
  const lastEditedAt = mapLastEditedAt(record.lastEditedAt);
  if (lastEditedAt === undefined) {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: comment #${databaseId} on ${label} has a missing or unparseable lastEditedAt`,
    );
  }
  const updatedAtRaw = record.updatedAt;
  const updatedAt =
    typeof updatedAtRaw === 'string' && !Number.isNaN(Date.parse(updatedAtRaw))
      ? updatedAtRaw
      : createdAt;
  return {
    id: databaseId,
    nodeId,
    body: record.body,
    createdAt,
    updatedAt,
    authorLogin: normalizeGraphqlAuthorLogin(record.author),
    lastEditedAt,
  };
}

function workItemCommentsQuery(side: WorkItemCommentSide): string {
  const connection = `comments(first:${WORK_ITEM_COMMENT_PAGE_SIZE},after:$cursor){ nodes { ${WORK_ITEM_COMMENT_NODE_FIELDS} } pageInfo { hasNextPage endCursor } }`;
  const selection =
    side === 'issue'
      ? `issue(number:$number){ ${connection} }`
      : `pullRequest(number:$number){ ${connection} }`;
  return `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$repo){
    ${selection}
  }
}`;
}

/** GitHub GraphQL errors the whole query when `issue(number:)` is asked
 * for a pull request (and the reverse). `gh api graphql` then exits
 * non-zero. That is type discrimination, not a transport or schema
 * failure, so the other side is still worth one query. */
function isUnresolvedWorkItemSide(
  error: unknown,
  side: WorkItemCommentSide,
): boolean {
  const text = error instanceof Error ? error.message : String(error);
  return side === 'issue'
    ? /could not resolve to an issue with the number/i.test(text)
    : /could not resolve to a pull request with the number/i.test(text);
}

function unresolvedWorkItemSideError(
  side: WorkItemCommentSide,
  number: number,
): WorkItemCommentReadError {
  const noun = side === 'issue' ? 'Issue' : 'PullRequest';
  return new WorkItemCommentReadError(
    `listWorkItemComments: Could not resolve to an ${noun} with the number of ${number}.`,
    false,
  );
}

function readAdapterGhText(
  deps: GithubProviderAdapterDeps,
  args: string[],
  timeoutMs: number | undefined,
): string {
  // The injected test seam stays `deps.ghText`. Production uses the
  // unbounded reader: a 100-comment page has no safe maxBuffer (#2935).
  if (deps.ghText === ghText) {
    return ghTextUnbounded(
      args,
      timeoutMs !== undefined ? { timeout: timeoutMs } : {},
    );
  }
  const options: GhTextOptions =
    timeoutMs !== undefined
      ? { ...GH_TEXT_LOOP_OPTIONS, timeout: timeoutMs }
      : GH_TEXT_LOOP_OPTIONS;
  return deps.ghText(args, options);
}

interface WorkItemCommentPage {
  comments: MappedWorkItemComment[];
  side: WorkItemCommentSide;
  hasNextPage: boolean;
  endCursor: string | null;
}

function readWorkItemCommentPage(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
  side: 'both' | WorkItemCommentSide,
  cursor: string | null,
  timeoutMs: number | undefined,
): WorkItemCommentPage {
  // A number is an issue or a pull request, never both. Ask for the issue
  // first. Only the specific "could not resolve to an Issue" failure
  // continues to the pull-request query. A schema or transport failure
  // does not.
  if (side === 'both') {
    try {
      return readWorkItemCommentPage(
        deps,
        owner,
        repo,
        number,
        'issue',
        cursor,
        timeoutMs,
      );
    } catch (error) {
      if (!isUnresolvedWorkItemSide(error, 'issue')) {
        throw error;
      }
    }
    return readWorkItemCommentPage(
      deps,
      owner,
      repo,
      number,
      'pullRequest',
      cursor,
      timeoutMs,
    );
  }
  const label = `${owner}/${repo}#${number}`;
  const apiArgs = [
    'api',
    'graphql',
    ...graphqlHostnameArgs(),
    '-f',
    `query=${workItemCommentsQuery(side)}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${number}`,
  ];
  if (cursor) {
    apiArgs.push('-f', `cursor=${cursor}`);
  }
  let raw: string;
  try {
    raw = readAdapterGhText(deps, apiArgs, timeoutMs);
  } catch (error) {
    // A load-control refusal started no request: rebuilding it as a
    // retryable transport failure would hide that from the retry loop.
    if (isNotDispatchedRefusal(error)) throw error;
    if (isUnresolvedWorkItemSide(error, side)) {
      throw unresolvedWorkItemSideError(side, number);
    }
    const detail = error instanceof Error ? error.message : String(error);
    throw preserveTransportEvidence(
      new WorkItemCommentReadError(
        `listWorkItemComments: GraphQL transport failed for ${label}: ${detail}`,
        true,
      ),
      error,
    );
  }
  let parsed: {
    errors?: { message?: unknown }[];
    data?: {
      repository?: {
        issue?: { comments?: unknown } | null;
        pullRequest?: { comments?: unknown } | null;
      } | null;
    };
  };
  try {
    parsed = JSON.parse(raw.trim() || '{}') as typeof parsed;
  } catch {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: GraphQL response was not JSON for ${label}`,
      true,
    );
  }
  if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
    const detail = parsed.errors
      .map((entry) => String(entry.message ?? ''))
      .filter(Boolean)
      .join('; ')
      .slice(0, 200);
    if (
      parsed.errors.every((entry) =>
        isUnresolvedWorkItemSide(new Error(String(entry.message ?? '')), side),
      )
    ) {
      throw unresolvedWorkItemSideError(side, number);
    }
    // A GraphQL throttle can arrive as a successful response whose `errors`
    // say so. Keep those messages as stderr-style evidence so the discovery
    // recovery path can still tell a rate limit from a defect (#3598).
    throw preserveTransportEvidence(
      new WorkItemCommentReadError(
        `listWorkItemComments: GraphQL errors for ${label}: ${detail}`,
      ),
      graphqlErrorEvidence(parsed.errors),
    );
  }
  const repository = parsed.data?.repository;
  if (repository == null) {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: ${label} returned no repository`,
    );
  }
  const resolvedSide = side;
  const node = side === 'issue' ? repository.issue : repository.pullRequest;
  if (node == null) {
    if (cursor == null) {
      throw unresolvedWorkItemSideError(side, number);
    }
    throw new WorkItemCommentReadError(
      `listWorkItemComments: ${label} ${side} disappeared during pagination`,
    );
  }
  const connection = node.comments;
  if (connection == null || typeof connection !== 'object') {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: ${label} returned a null comments connection`,
    );
  }
  const typed = connection as {
    nodes?: unknown;
    pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
  };
  if (!Array.isArray(typed.nodes)) {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: ${label} comments page is missing a nodes array`,
    );
  }
  const pageInfo = typed.pageInfo;
  if (pageInfo == null || typeof pageInfo.hasNextPage !== 'boolean') {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: ${label} comments page hasNextPage is not a boolean`,
    );
  }
  const endCursor =
    typeof pageInfo.endCursor === 'string' && pageInfo.endCursor !== ''
      ? pageInfo.endCursor
      : null;
  if (pageInfo.hasNextPage && !endCursor) {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: page reported hasNextPage without endCursor for ${label}`,
    );
  }
  return {
    comments: typed.nodes.map((node) => mapWorkItemGraphqlComment(node, label)),
    side: resolvedSide,
    hasNextPage: pageInfo.hasNextPage,
    endCursor,
  };
}

function collectWorkItemCommentsWithEditState(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
  timeoutMs: number | undefined,
): ProviderComment[] {
  const label = `${owner}/${repo}#${number}`;
  const seen = new Set<string>();
  let side: 'both' | WorkItemCommentSide = 'both';
  let cursor: string | null = null;
  const out: ProviderComment[] = [];
  while (true) {
    const requestKey = `${side}:${cursor ?? ''}`;
    if (seen.has(requestKey)) {
      throw new WorkItemCommentReadError(
        `listWorkItemComments: repeated comments cursor for ${label}`,
      );
    }
    seen.add(requestKey);
    const page = readWorkItemCommentPage(
      deps,
      owner,
      repo,
      number,
      side,
      cursor,
      timeoutMs,
    );
    side = page.side;
    out.push(
      ...page.comments.map((comment) => ({
        id: comment.id,
        nodeId: comment.nodeId,
        body: comment.body,
        createdAt: comment.createdAt,
        updatedAt: comment.updatedAt,
        authorLogin: comment.authorLogin,
        lastEditedAt: comment.lastEditedAt,
      })),
    );
    if (!page.hasNextPage) {
      return out;
    }
    cursor = page.endCursor;
  }
}

async function collectWorkItemCommentsWithEditStateRetrying(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
): Promise<MappedWorkItemComment[]> {
  const label = `${owner}/${repo}#${number}`;
  const seen = new Set<string>();
  let side: 'both' | WorkItemCommentSide = 'both';
  let cursor: string | null = null;
  const out: MappedWorkItemComment[] = [];
  while (true) {
    const requestKey = `${side}:${cursor ?? ''}`;
    if (seen.has(requestKey)) {
      throw new WorkItemCommentReadError(
        `listWorkItemComments: repeated comments cursor for ${label}`,
      );
    }
    seen.add(requestKey);
    const page = await withBoundedRetry(
      async () =>
        readWorkItemCommentPage(
          deps,
          owner,
          repo,
          number,
          side,
          cursor,
          undefined,
        ),
      { isRetryable: isRetryableWorkItemCommentError },
    );
    side = page.side;
    out.push(...page.comments);
    if (!page.hasNextPage) {
      return out;
    }
    cursor = page.endCursor;
  }
}

function toRawRestComment(
  comment: MappedWorkItemComment,
): Record<string, unknown> {
  return {
    id: comment.id,
    node_id: comment.nodeId,
    body: comment.body,
    created_at: comment.createdAt,
    updated_at: comment.updatedAt,
    user: { login: comment.authorLogin },
    last_edited_at: comment.lastEditedAt,
  };
}

function parseIncludedRestPage(raw: string): {
  data: unknown;
  link: string | undefined;
} {
  const trimmed = raw.trim();
  if (!/^HTTP\/\d/i.test(trimmed)) {
    throw new WorkItemCommentReadError(
      'listWorkItemComments: REST page is missing an HTTP envelope',
      true,
    );
  }
  const sections = raw.split(/\r?\n\r?\n/);
  const body = sections.pop()?.trim() ?? '';
  const headerBlock = sections.pop() ?? '';
  const headers: Record<string, string> = {};
  for (const line of headerBlock.split(/\r?\n/).slice(1)) {
    const separator = line.indexOf(':');
    if (separator <= 0) {
      continue;
    }
    headers[line.slice(0, separator).trim().toLowerCase()] = line
      .slice(separator + 1)
      .trim();
  }
  let data: unknown;
  try {
    data = JSON.parse(body || '[]');
  } catch {
    throw new WorkItemCommentReadError(
      'listWorkItemComments: REST page body was not JSON',
      true,
    );
  }
  return { data, link: headers.link };
}

function linkHeaderHasNext(link: string | undefined): boolean {
  if (!link) {
    return false;
  }
  return link.split(',').some((part) => /rel="?next"?/i.test(part));
}

function readRestCommentPage(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
  page: number,
): { rows: unknown[]; hasNextPage: boolean } {
  const raw = readAdapterGhText(
    deps,
    [
      'api',
      ...graphqlHostnameArgs(),
      '--include',
      `repos/${owner}/${repo}/issues/${number}/comments?per_page=${WORK_ITEM_COMMENT_PAGE_SIZE}&page=${page}`,
    ],
    undefined,
  );
  const parsed = parseIncludedRestPage(raw);
  if (!Array.isArray(parsed.data)) {
    throw new WorkItemCommentReadError(
      `listWorkItemComments: REST page ${page} for ${owner}/${repo}#${number} was not an array`,
    );
  }
  return { rows: parsed.data, hasNextPage: linkHeaderHasNext(parsed.link) };
}

/** Bounds the single unpaginated `last:N` page {@link
 * fetchReviewThreadCommentUserContentEdits} reads per comment -- the two
 * merge-gate collectors and F4 `audit-pr-cleanup.mts` (#3791) that call
 * it already scope `nodeIds` to a small, bounded set (advisory-bot
 * thread comments edited after their thread's disposition), and a
 * comment whose real edit history exceeds this page
 * is reported with `totalCount > edits.length`, which the caller treats
 * as an incomplete/unverifiable history (fails closed to `updatedAt`
 * dating, `protocol-helpers.mts`'s
 * `resolveThreadCommentRevisionDatingOutcome`) rather than a reason to
 * paginate further. */
const REVIEW_THREAD_COMMENT_EDITS_PAGE_SIZE = 20;

/**
 * #3269: batch-resolve GraphQL `PullRequestReviewComment.userContentEdits`
 * for the given comment node ids via `nodes(ids:)`, chunked to 100 ids per
 * request (matching {@link fetchLastEditedAtByNodeId}'s own convention).
 * Backs {@link ProviderPort.getReviewThreadCommentUserContentEdits} -- see
 * that method's doc comment for the full contract (bounded page size,
 * `totalCount` vs. `edits.length`, connection order, fail-fast on a
 * missing/mismatched node).
 */
export function fetchReviewThreadCommentUserContentEdits(
  ghTextFn: typeof ghText,
  nodeIds: string[],
): ProviderReviewThreadCommentEditHistory[] {
  const result: ProviderReviewThreadCommentEditHistory[] = [];
  if (nodeIds.length === 0) {
    return result;
  }
  const query = `query($ids:[ID!]!){
  nodes(ids:$ids) {
    id
    ... on PullRequestReviewComment {
      userContentEdits(last:${REVIEW_THREAD_COMMENT_EDITS_PAGE_SIZE}) {
        totalCount
        nodes { editedAt diff editor { login } deletedAt }
      }
    }
  }
}`;
  const chunkSize = 100;
  for (let start = 0; start < nodeIds.length; start += chunkSize) {
    const chunk = nodeIds.slice(start, start + chunkSize);
    const apiArgs = [
      'api',
      'graphql',
      ...graphqlHostnameArgs(),
      '-f',
      `query=${query}`,
      ...chunk.flatMap((id) => ['-f', `ids[]=${id}`]),
    ];
    const parsed = JSON.parse(ghTextFn(apiArgs, GH_TEXT_LOOP_OPTIONS));
    assertNoGraphqlErrors(parsed, 'fetchReviewThreadCommentUserContentEdits');
    const nodes = (parsed as { data?: { nodes?: unknown[] } })?.data?.nodes;
    if (!Array.isArray(nodes) || nodes.length !== chunk.length) {
      throw new Error(
        `fetchReviewThreadCommentUserContentEdits: expected ${chunk.length} node(s), got ${
          Array.isArray(nodes) ? nodes.length : 'none'
        }`,
      );
    }
    nodes.forEach((node, index) => {
      const expectedId = chunk[index];
      const typed = node as {
        id?: unknown;
        userContentEdits?: {
          totalCount?: unknown;
          nodes?: unknown[];
        } | null;
      } | null;
      if (typed == null || String(typed.id ?? '') !== expectedId) {
        throw new Error(
          `fetchReviewThreadCommentUserContentEdits: node ${expectedId} missing or mismatched in response`,
        );
      }
      const connection = typed.userContentEdits;
      const totalCount =
        typeof connection?.totalCount === 'number' ? connection.totalCount : 0;
      const rawEdits = Array.isArray(connection?.nodes) ? connection.nodes : [];
      const edits: ProviderReviewThreadCommentEdit[] = rawEdits.map((raw) => {
        // Copilot review, PR #3430: a `null` VALUE for the explicitly
        // selected `deletedAt` field is GitHub's genuine "not deleted"
        // signal (matches every other selected field's own null-means-
        // absent contract), but a raw node that is itself `null`, not an
        // object, or missing the `deletedAt` KEY entirely means this
        // specific entry never resolved as expected -- a partial/
        // malformed response, not a real "not deleted" answer. Mapping
        // that malformed case to the SAME `null` a genuine non-deletion
        // produces would let
        // `resolveThreadCommentRevisionDatingOutcome`'s `deletedAt !=
        // null` fail-closed check silently miss it. Throw instead, so
        // the collector's own try/catch around this whole fetch takes
        // its documented fail-closed `updatedAt`-dating path.
        if (raw == null || typeof raw !== 'object' || !('deletedAt' in raw)) {
          throw new Error(
            `fetchReviewThreadCommentUserContentEdits: node ${expectedId} has a malformed userContentEdits entry`,
          );
        }
        const typedEdit = raw as {
          editedAt?: unknown;
          diff?: unknown;
          editor?: { login?: unknown } | null;
          deletedAt?: unknown;
        };
        // Copilot review, PR #3430 (round 2): the key-presence check above
        // only rules out an ENTIRELY missing `deletedAt` field -- it says
        // nothing about the VALUE once the key exists. GraphQL's `DateTime`
        // type is either `null` or a string for a well-formed response, so
        // any OTHER type (a number, object, boolean, or an explicit
        // `undefined` value on an otherwise-present key) is just as
        // malformed as a missing key, and mapping it to the same `null` a
        // genuine "not deleted" answer produces would be exactly the bug
        // this whole check exists to close. Reject it explicitly rather
        // than silently coercing.
        if (
          typedEdit.deletedAt !== null &&
          typeof typedEdit.deletedAt !== 'string'
        ) {
          throw new Error(
            `fetchReviewThreadCommentUserContentEdits: node ${expectedId} has a non-string, non-null deletedAt value`,
          );
        }
        return {
          editedAt:
            typeof typedEdit.editedAt === 'string' ? typedEdit.editedAt : null,
          diff: typeof typedEdit.diff === 'string' ? typedEdit.diff : null,
          editorLogin:
            typedEdit.editor?.login == null
              ? null
              : String(typedEdit.editor.login),
          deletedAt: typedEdit.deletedAt,
        };
      });
      result.push({ commentId: expectedId, totalCount, edits });
    });
  }
  return result;
}

/**
 * Backs {@link ProviderPort.getWorkItemUserContentEdits} (via
 * {@link fetchWorkItemUserContentEdits}'s full backward-pagination loop
 * over this single-page fetch) and, directly (one call, no pagination --
 * Codex review, PR #2840, round 12; previously a thin `.map` over the
 * former's full result, which paginated the entire history just to read
 * one timestamp), {@link ProviderPort.getWorkItemUserContentEditTimestamps}.
 * Extracted to a standalone function, rather than one method calling the
 * other via `this`, since every other method on the returned adapter
 * object is a plain closure over `deps`/`owner`/`repo` with no `this`
 * usage anywhere else in this file.
 *
 * #2767: widened from #2762's original `editedAt`-only query to also
 * select `editor { login }`, so a caller can evaluate WHO made each edit
 * (a `trustedEditor` structural-evidence signal) as well as WHEN.
 * `editor` resolves to `null` for a deleted/ghost account -- GitHub still
 * records the edit itself.
 */
/** Bounds the backward-pagination loop in {@link fetchWorkItemUserContentEdits}
 * below: 10 pages of 100 edits each (1,000 total) is far beyond any
 * realistic issue's edit history, so hitting it indicates a runaway
 * connection (or a malicious/corrupted response) rather than a genuine
 * long-lived issue -- fail closed (throw) past this rather than silently
 * truncating the trust-relevant editor set the way the un-paginated
 * `last:100` query already did. */
const USER_CONTENT_EDITS_MAX_PAGES = 10;

/** Bounds the forward-pagination loop in
 * {@link fetchCheckRunWorkflowPaths} (kurone-kito/idd-skill#2926, Copilot +
 * Codex review, PR #2930): 20 pages of 100 check suites each (2,000 total)
 * is far beyond any realistic commit's check-suite count -- fail closed
 * (throw) past this rather than silently truncating the coverage the
 * un-paginated `first:100` query originally claimed but did not enforce. */
const CHECK_RUN_WORKFLOW_PATH_MAX_PAGES = 20;

/** Bounds the forward-pagination loop for a PR's status-check rollup. */
const STATUS_CHECK_ROLLUP_MAX_PAGES = 20;

function normalizeStatusCheckRollupNode(
  node: unknown,
): Record<string, unknown> | null {
  if (!node || typeof node !== 'object' || Array.isArray(node)) {
    return null;
  }
  const raw = node as Record<string, unknown>;
  const type = String(raw.__typename ?? '');
  if (type === 'CheckRun') {
    const checkSuite =
      raw.checkSuite &&
      typeof raw.checkSuite === 'object' &&
      !Array.isArray(raw.checkSuite)
        ? (raw.checkSuite as Record<string, unknown>)
        : {};
    const app =
      checkSuite.app &&
      typeof checkSuite.app === 'object' &&
      !Array.isArray(checkSuite.app)
        ? (checkSuite.app as Record<string, unknown>)
        : {};
    const rawWorkflowRun = checkSuite.workflowRun;
    const workflowRunPresent =
      rawWorkflowRun !== null &&
      typeof rawWorkflowRun === 'object' &&
      !Array.isArray(rawWorkflowRun);
    const workflowRun = workflowRunPresent
      ? (rawWorkflowRun as Record<string, unknown>)
      : {};
    const file =
      workflowRun.file &&
      typeof workflowRun.file === 'object' &&
      !Array.isArray(workflowRun.file)
        ? (workflowRun.file as Record<string, unknown>)
        : {};
    const workflow =
      workflowRun.workflow &&
      typeof workflowRun.workflow === 'object' &&
      !Array.isArray(workflowRun.workflow)
        ? (workflowRun.workflow as Record<string, unknown>)
        : {};
    return {
      __typename: 'CheckRun',
      name: raw.name,
      status: raw.status,
      conclusion: raw.conclusion,
      detailsUrl: raw.detailsUrl,
      startedAt: raw.startedAt,
      completedAt: raw.completedAt,
      appSlug: app.slug == null ? null : String(app.slug).trim() || null,
      workflowRunPresent,
      // GitHub's GraphQL statusCheckRollup does not expose workflowName or
      // workflowPath directly; derive both from the check suite's associated
      // workflow run, whose identity is provider-owned rather than inferred
      // from a check-run display name.
      workflowName: String(workflow.name ?? ''),
      workflowPath: file.path == null ? null : String(file.path),
    };
  }
  if (type === 'StatusContext') {
    const state = String(raw.state ?? '')
      .trim()
      .toUpperCase();
    const completedAt =
      ['SUCCESS', 'FAILURE', 'ERROR'].includes(state) &&
      typeof raw.updatedAt === 'string'
        ? raw.updatedAt
        : null;
    return {
      __typename: 'StatusContext',
      context: raw.context,
      state: raw.state,
      targetUrl: raw.targetUrl,
      ...(completedAt === null ? {} : { completedAt }),
      // StatusContext has no startedAt field in GraphQL. Its creation time
      // preserves the ordering signal the provider exposes.
      startedAt: raw.createdAt,
    };
  }
  return raw;
}

/** Fetch the complete, workflow-identity-enriched status rollup for a PR. */
function fetchChangeRequestBranchAndChecks(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
): ProviderChangeRequestBranchAndChecks {
  let after: string | null = null;
  let headSha = '';
  let baseRefName = '';
  const statusCheckRollup: Record<string, unknown>[] = [];

  for (let page = 0; page < STATUS_CHECK_ROLLUP_MAX_PAGES; page += 1) {
    const query = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      headRefOid
      baseRefName
      statusCheckRollup{
        contexts(first:100,after:$after){
          nodes{
            __typename
            ... on CheckRun{
              name status conclusion detailsUrl startedAt completedAt
              checkSuite{
                app{slug}
                workflowRun{
                  file{path}
                  workflow{name}
                }
              }
            }
            ... on StatusContext{context state targetUrl createdAt updatedAt}
          }
          pageInfo{hasNextPage endCursor}
        }
      }
    }
  }
}`;
    const apiArgs = [
      'api',
      'graphql',
      ...graphqlHostnameArgs(),
      '-f',
      `query=${query}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `repo=${repo}`,
      '-F',
      `number=${number}`,
    ];
    if (after) {
      apiArgs.push('-f', `after=${after}`);
    }
    const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
    assertNoGraphqlErrors(raw, 'getChangeRequestBranchAndChecks');
    const pullRequest = raw?.data?.repository?.pullRequest as
      | {
          headRefOid?: unknown;
          baseRefName?: unknown;
          statusCheckRollup?: {
            contexts?: {
              nodes?: unknown;
              pageInfo?: {
                hasNextPage?: unknown;
                endCursor?: unknown;
              };
            } | null;
          } | null;
        }
      | null
      | undefined;
    if (!pullRequest) {
      throw new Error(
        `getChangeRequestBranchAndChecks failed: pull request #${number} was not found`,
      );
    }
    const pageHeadSha = String(pullRequest.headRefOid ?? '');
    const pageBaseRefName = String(pullRequest.baseRefName ?? '');
    if (page === 0) {
      headSha = pageHeadSha;
      baseRefName = pageBaseRefName;
    } else if (pageHeadSha !== headSha || pageBaseRefName !== baseRefName) {
      throw new Error(
        'getChangeRequestBranchAndChecks: PR head or base ref changed during status-check pagination',
      );
    }
    if (!Object.hasOwn(pullRequest, 'statusCheckRollup')) {
      throw new Error(
        'getChangeRequestBranchAndChecks: status-check rollup field is missing',
      );
    }
    const rollup = pullRequest.statusCheckRollup;
    if (rollup === null) {
      if (page !== 0 || after !== null || statusCheckRollup.length > 0) {
        throw new Error(
          'getChangeRequestBranchAndChecks: status-check rollup became null during pagination',
        );
      }
      return { headSha, baseRefName, statusCheckRollup };
    }
    const contexts = rollup?.contexts;
    if (
      !contexts ||
      !Array.isArray(contexts.nodes) ||
      !contexts.pageInfo ||
      typeof contexts.pageInfo.hasNextPage !== 'boolean'
    ) {
      throw new Error(
        'getChangeRequestBranchAndChecks: status-check rollup contexts connection is missing or incomplete',
      );
    }
    for (const node of contexts.nodes) {
      const normalized = normalizeStatusCheckRollupNode(node);
      if (!normalized) {
        // A null entry can hide a check; never drop it and report the page
        // as complete.
        throw new Error(
          'getChangeRequestBranchAndChecks: status-check rollup contains a null or unreadable node',
        );
      }
      statusCheckRollup.push(normalized);
    }
    const hasNextPage = contexts.pageInfo.hasNextPage;
    if (!hasNextPage) {
      return { headSha, baseRefName, statusCheckRollup };
    }
    const nextCursor = String(contexts?.pageInfo?.endCursor ?? '');
    if (!nextCursor) {
      throw new Error(
        'getChangeRequestBranchAndChecks: page reported hasNextPage without endCursor',
      );
    }
    after = nextCursor;
  }

  throw new Error(
    `getChangeRequestBranchAndChecks: exceeded ${STATUS_CHECK_ROLLUP_MAX_PAGES} status-check pages`,
  );
}

/** Bounds the forward-pagination loop for one pull request's closing-issue
 * references: 20 pages of 100, the same cap as the status-check rollup. */
const CLOSING_ISSUE_REFERENCES_MAX_PAGES = 20;

/** Page size of the open-pull-request scan behind
 * {@link listOpenChangeRequestClosingIssueNumbers}. */
const OPEN_CHANGE_REQUEST_SCAN_PAGE_SIZE = 100;

/** One closing-issue reference, reduced to the fields its callers read: the
 * issue number, the repository it belongs to, and its URL when GitHub reports
 * one. `url` is absent (not `undefined`) when the node has none. */
export interface ClosingIssueReference {
  number: number;
  repository: { name: string; owner: { login: string } };
  url?: string;
}

/**
 * Validates one `closingIssuesReferences` node (kurone-kito/idd-skill#4721).
 * A node with no usable number or repository identity fails the lookup: a
 * caller that defaults a missing `repository` to the same repository would
 * otherwise read a cross-repository close as a same-repository one. A
 * non-empty `url` is carried through as an additive field (kurone-kito/idd-skill#4737).
 */
function closingIssueReferenceFromNode(node: unknown): ClosingIssueReference {
  const record = node as {
    number?: unknown;
    url?: unknown;
    repository?: { name?: unknown; owner?: { login?: unknown } | null } | null;
  } | null;
  const number =
    typeof record?.number === 'number' ? record.number : Number.NaN;
  const name = record?.repository?.name;
  const login = record?.repository?.owner?.login;
  if (
    !Number.isInteger(number) ||
    number <= 0 ||
    typeof name !== 'string' ||
    name === '' ||
    typeof login !== 'string' ||
    login === ''
  ) {
    throw new Error(
      'closingIssuesReferences lookup: a reference has no usable number or repository identity',
    );
  }
  const url = record?.url;
  return {
    number,
    repository: { name, owner: { login } },
    ...(typeof url === 'string' && url !== '' ? { url } : {}),
  };
}

/**
 * Validates one GraphQL connection page (kurone-kito/idd-skill#4721) and
 * returns its nodes. A null connection, a non-array `nodes`, or a `pageInfo`
 * without a boolean `hasNextPage` fails the lookup, so an incomplete response
 * is never read as an empty result. `label` names the caller in the error.
 */
function graphqlConnectionPage(
  connection: unknown,
  label: string,
): { nodes: unknown[]; hasNextPage: boolean; endCursor: string } {
  const typed = connection as {
    nodes?: unknown;
    pageInfo?: { hasNextPage?: unknown; endCursor?: unknown } | null;
  } | null;
  const pageInfo = typed?.pageInfo;
  if (
    !typed ||
    !Array.isArray(typed.nodes) ||
    pageInfo == null ||
    typeof pageInfo !== 'object' ||
    typeof pageInfo.hasNextPage !== 'boolean'
  ) {
    throw new Error(
      `${label}: connection is null/absent or malformed (missing nodes/pageInfo/hasNextPage)`,
    );
  }
  return {
    nodes: typed.nodes,
    hasNextPage: pageInfo.hasNextPage,
    endCursor: typeof pageInfo.endCursor === 'string' ? pageInfo.endCursor : '',
  };
}

/**
 * Reads every closing-issue reference of one pull request through GraphQL,
 * paging the whole connection (kurone-kito/idd-skill#4721). `gh pr view
 * --json` no longer names `closingIssuesReferences`, because older GitHub CLI
 * releases reject that field. When `expectedHeadSha` is set, the GraphQL head
 * must equal it, so a snapshot never mixes references from one head with the
 * rest of its view taken from another.
 */
function fetchChangeRequestClosingIssueReferences(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
  expectedHeadSha: string | null,
): ClosingIssueReference[] {
  const label = 'closingIssuesReferences lookup';
  const references: ClosingIssueReference[] = [];
  let after: string | null = null;
  let headSha = '';

  for (let page = 0; page < CLOSING_ISSUE_REFERENCES_MAX_PAGES; page += 1) {
    const query = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      headRefOid
      closingIssuesReferences(first:100,after:$after){
        nodes{number url repository{name owner{login}}}
        pageInfo{hasNextPage endCursor}
      }
    }
  }
}`;
    const apiArgs = [
      'api',
      'graphql',
      ...graphqlHostnameArgs(),
      '-f',
      `query=${query}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `repo=${repo}`,
      '-F',
      `number=${number}`,
    ];
    if (after) {
      apiArgs.push('-f', `after=${after}`);
    }
    const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
    assertNoGraphqlErrors(raw, label);
    const pullRequest = raw?.data?.repository?.pullRequest as
      | { headRefOid?: unknown; closingIssuesReferences?: unknown }
      | null
      | undefined;
    if (!pullRequest) {
      throw new Error(`${label} failed: pull request #${number} was not found`);
    }
    const pageHeadSha = String(pullRequest.headRefOid ?? '');
    if (pageHeadSha === '') {
      throw new Error(`${label}: pull request #${number} returned no head SHA`);
    }
    if (page === 0) {
      headSha = pageHeadSha;
      if (expectedHeadSha !== null && pageHeadSha !== expectedHeadSha) {
        throw new Error(
          `${label}: pull request #${number} head is ${pageHeadSha}, expected ${expectedHeadSha}`,
        );
      }
    } else if (pageHeadSha !== headSha) {
      throw new Error(
        `${label}: pull request #${number} head changed during pagination`,
      );
    }
    const connection = graphqlConnectionPage(
      pullRequest.closingIssuesReferences,
      label,
    );
    for (const node of connection.nodes) {
      references.push(closingIssueReferenceFromNode(node));
    }
    if (!connection.hasNextPage) {
      return references;
    }
    if (!connection.endCursor) {
      throw new Error(`${label}: page reported hasNextPage without endCursor`);
    }
    after = connection.endCursor;
  }

  throw new Error(
    `${label}: exceeded ${CLOSING_ISSUE_REFERENCES_MAX_PAGES} pages`,
  );
}

/**
 * Reads one pull request's closing-issue references for a caller outside this
 * adapter (kurone-kito/idd-skill#4737), through the private paginated reader
 * above, with `ghTextFn` as the gh text runner. `expectedHeadSha` pins the
 * read to one head: a null, empty, or non-40-character hexadecimal value is
 * rejected before any read, and an upper-case value is lower-cased first,
 * because the private reader compares the head strictly. Every returned
 * reference must carry a non-empty `url`; a reference without one fails the
 * read, so a caller never receives an empty set for a failed lookup. A reader
 * error propagates with its own message.
 */
export function readChangeRequestClosingIssueReferences(
  ghTextFn: typeof ghText,
  owner: string,
  repo: string,
  number: number,
  expectedHeadSha: string | null,
): ClosingIssueReference[] {
  if (typeof expectedHeadSha !== 'string') {
    throw new Error(
      'closingIssuesReferences lookup: the expected head SHA is missing',
    );
  }
  const head = expectedHeadSha.toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(head)) {
    throw new Error(
      'closingIssuesReferences lookup: the expected head SHA must be 40 hexadecimal characters',
    );
  }
  const references = fetchChangeRequestClosingIssueReferences(
    { ...DEFAULT_DEPS, ghText: ghTextFn },
    owner,
    repo,
    number,
    head,
  );
  for (const reference of references) {
    if (reference.url === undefined) {
      throw new Error(
        `closingIssuesReferences lookup: reference #${reference.number} has no url`,
      );
    }
  }
  return references;
}

/** What {@link listChangeRequestFilesForRenames} read from the REST rows. */
export interface ChangeRequestRenameFiles {
  /** How many rows the `pulls/{number}/files` endpoint returned. */
  rowCount: number;
  /** The `previous_filename` of each renamed row, in row order. */
  previousFilenames: string[];
}

/**
 * Reads one page-set of REST rows. `path` is the `pulls/{number}/files`
 * endpoint with its query; the return value is every row. The default is the
 * paginated `gh api` reader, whose over-ceiling failure
 * (`GhPaginatedResponseLimitError`) a caller must treat as a failed read.
 */
export type ChangeRequestFilesFetchPage = (path: string) => unknown;

const defaultChangeRequestFilesFetchPage: ChangeRequestFilesFetchPage = (
  path,
) => ghApiJson(path, { paginate: true });

/**
 * An owner or repository name that is safe to place in a REST path. The reader
 * in `low-risk-tier-files.mts` keeps the same pattern for its own up-front
 * check, so change both together.
 */
const REST_PATH_NAME_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9_.-]+$/;

/**
 * Reads one pull request's REST file rows for its renames
 * (kurone-kito/idd-skill#5461, roadmap #5459): the row count and the
 * `previous_filename` of each renamed row. GraphQL's changed-file type has no
 * previous path, so a caller that must list the old path of a rename reads
 * REST for that pull request, and only then. Standalone on purpose: it is not
 * a member of the provider port, and
 * `listChangeRequestRenamedFromPaths` is unchanged. A renamed row is one with
 * `status === 'renamed'`. `fetchPage` defaults to the real paginated REST
 * call, so a test can force each failure.
 *
 * The call throws, never returns a partial result, when the owner or the
 * repository is not a plain name, the response is not an array, a row is not
 * an object (an array or `null` is not) or has no string `status`, or a renamed
 * row has no `previous_filename`; a failure of `fetchPage` (including
 * `GhPaginatedResponseLimitError` at the 8 MiB paginated response ceiling)
 * propagates. The endpoint returns at most 3,000 rows, so a caller treats a
 * row count of 3,000 or more as possibly truncated.
 */
export function listChangeRequestFilesForRenames(
  owner: string,
  repo: string,
  number: number,
  fetchPage: ChangeRequestFilesFetchPage = defaultChangeRequestFilesFetchPage,
): ChangeRequestRenameFiles {
  const label = 'pull request rename files';
  if (
    typeof owner !== 'string' ||
    typeof repo !== 'string' ||
    !REST_PATH_NAME_PATTERN.test(owner) ||
    !REST_PATH_NAME_PATTERN.test(repo)
  ) {
    throw new Error(
      `${label}: the owner or the repository is not a plain name`,
    );
  }
  if (!Number.isSafeInteger(number) || number < 1) {
    throw new Error(`${label}: the pull request number must be positive`);
  }
  const rows = fetchPage(
    `repos/${owner}/${repo}/pulls/${number}/files?per_page=100`,
  );
  if (!Array.isArray(rows)) {
    throw new Error(`${label}: the files response is not an array`);
  }
  const previousFilenames: string[] = [];
  for (const row of rows as unknown[]) {
    if (typeof row !== 'object' || row === null || Array.isArray(row)) {
      throw new Error(`${label}: a files row is not an object`);
    }
    const { status, previous_filename: previousFilename } = row as {
      status?: unknown;
      previous_filename?: unknown;
    };
    if (typeof status !== 'string') {
      throw new Error(`${label}: a files row has no status`);
    }
    if (status !== 'renamed') {
      continue;
    }
    if (typeof previousFilename !== 'string' || previousFilename === '') {
      throw new Error(`${label}: a renamed row has no previous_filename`);
    }
    previousFilenames.push(previousFilename);
  }
  return { rowCount: rows.length, previousFilenames };
}

/**
 * The open-pull-request scan behind
 * {@link ProviderPort.listIssueNumbersClosedByOpenChangeRequests}
 * (kurone-kito/idd-skill#4721). Reads up to `limit` open pull requests, newest
 * first (the order `gh pr list` uses), and returns every issue number that any
 * of them closes. A pull request whose first inner page reports more
 * references is read in full through
 * {@link fetchChangeRequestClosingIssueReferences}. Pull requests beyond
 * `limit` are dropped, as the port documents.
 */
function listOpenChangeRequestClosingIssueNumbers(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  limit: number,
): number[] {
  const label = 'open pull request scan';
  if (!Number.isInteger(limit) || limit < 0) {
    throw new Error(`${label}: limit must be a non-negative integer`);
  }
  const numbers = new Set<number>();
  let remaining = limit;
  let after: string | null = null;

  while (remaining > 0) {
    const pageSize = Math.min(OPEN_CHANGE_REQUEST_SCAN_PAGE_SIZE, remaining);
    const query = `query($owner:String!,$repo:String!,$first:Int!,$after:String){
  repository(owner:$owner,name:$repo){
    pullRequests(states:OPEN,first:$first,after:$after,orderBy:{field:CREATED_AT,direction:DESC}){
      nodes{
        number
        closingIssuesReferences(first:100){
          nodes{number repository{name owner{login}}}
          pageInfo{hasNextPage endCursor}
        }
      }
      pageInfo{hasNextPage endCursor}
    }
  }
}`;
    const apiArgs = [
      'api',
      'graphql',
      ...graphqlHostnameArgs(),
      '-f',
      `query=${query}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `repo=${repo}`,
      '-F',
      `first=${pageSize}`,
    ];
    if (after) {
      apiArgs.push('-f', `after=${after}`);
    }
    const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
    assertNoGraphqlErrors(raw, label);
    const pulls = graphqlConnectionPage(
      raw?.data?.repository?.pullRequests,
      label,
    );
    if (pulls.nodes.length === 0 && pulls.hasNextPage) {
      throw new Error(`${label}: page reported hasNextPage with no nodes`);
    }
    for (const pull of pulls.nodes) {
      const record = pull as {
        number?: unknown;
        closingIssuesReferences?: unknown;
      } | null;
      const pullNumber =
        typeof record?.number === 'number' ? record.number : Number.NaN;
      if (!Number.isInteger(pullNumber) || pullNumber <= 0) {
        throw new Error(`${label}: a pull request has no usable number`);
      }
      const refs = graphqlConnectionPage(
        record?.closingIssuesReferences,
        label,
      );
      if (refs.hasNextPage && !refs.endCursor) {
        // Reject a missing cursor before the fallback read, which ignores this
        // page's cursor, so a malformed page cannot be accepted as complete.
        throw new Error(
          `${label}: pull request #${pullNumber} reported hasNextPage without endCursor`,
        );
      }
      const pullRefs = refs.hasNextPage
        ? fetchChangeRequestClosingIssueReferences(
            deps,
            owner,
            repo,
            pullNumber,
            null,
          )
        : refs.nodes.map(closingIssueReferenceFromNode);
      for (const ref of pullRefs) {
        numbers.add(ref.number);
      }
    }
    remaining -= pulls.nodes.length;
    if (!pulls.hasNextPage) {
      break;
    }
    if (!pulls.endCursor) {
      throw new Error(`${label}: page reported hasNextPage without endCursor`);
    }
    after = pulls.endCursor;
  }
  return [...numbers];
}

/**
 * One page of {@link listCheckRunWorkflowPaths}'s check-suite connection,
 * flattened into `{detailsUrl, workflowPath}` entries.
 *
 * kurone-kito/idd-skill#2926 (Copilot review, PR #2930): a check suite
 * legitimately produces AT MOST ONE check-run instance of a given name --
 * the documented multi-instance `idd-advisory-convergence` scenario always
 * arises from TWO SEPARATE workflow runs (two separate check suites), never
 * two check-runs sharing ONE suite. More than one same-named check-run in a
 * single suite is exactly what GitHub's own documented check-suite pooling
 * quirk produces when a forged check-run -- its own unique `detailsUrl`, so
 * the caller's duplicate-`detailsUrl` defense never fires on it -- gets
 * attached to an existing GENUINE suite instead of its own creating job's
 * suite: the collector would otherwise hand that suite's real
 * `workflowPath` to the forged instance too, reopening the exact
 * `groupChecksByProducer` dedup this issue exists to close. So a suite
 * with more than one matching check-run reports `workflowPath: null` for
 * ALL of them -- unresolved, never silently trusted -- rather than reports
 * the suite's real path for any of them. This empirically does NOT
 * conflict with this repository's own `gh run rerun`-based recovery
 * (`rerun-advisory-convergence.mts`): a live check against this issue's
 * own PR #2930, whose `idd-advisory-convergence` check was itself rerun 3
 * times during review, still showed exactly one matching check-run per
 * suite throughout (Codex review round 3 raised this as a P1 concern;
 * rejected with that evidence -- see the PR's own review thread).
 *
 * The "more than one" count uses the RAW node list, including any `null`
 * entries (round 3 -- Copilot review, PR #2930): filtering nulls out
 * first let `[validCheckRun, null]` look like a trusted singleton even
 * though a second, unidentifiable check-run could be hiding behind the
 * `null`.
 *
 * kurone-kito/idd-skill#3256: `event` (the check suite's
 * `workflowRun.event`) follows the identical same-suite ambiguity rule as
 * `workflowPath` above -- a suite with more than one matching check-run
 * reports `event: null` for every one of them too, never the suite's real
 * triggering event for any of them, for the same forged-check-run reason
 * `workflowPath` already documents.
 */
function checkRunWorkflowPathsFromSuiteNodes(
  suiteNodes: unknown,
): ProviderCheckRunWorkflowPath[] {
  const out: ProviderCheckRunWorkflowPath[] = [];
  if (!Array.isArray(suiteNodes)) {
    return out;
  }
  for (const suite of suiteNodes as ({
    workflowRun?: { file?: { path?: unknown } | null; event?: unknown } | null;
    checkRuns?: { nodes?: ({ detailsUrl?: unknown } | null)[] } | null;
  } | null)[]) {
    // GraphQL can return a `null` list item for a nullable type under a
    // partial-error response -- guarded explicitly (matching this file's
    // `Array.isArray` convention) rather than relying on the sole caller's
    // try/catch to turn a thrown TypeError into the same fail-closed
    // outcome a skip already produces here.
    if (!suite) continue;
    const path = suite.workflowRun?.file?.path;
    const workflowPath = path == null ? null : String(path);
    const event = suite.workflowRun?.event;
    const workflowEvent = event == null ? null : String(event);
    const checkRunNodes = suite.checkRuns?.nodes;
    if (!Array.isArray(checkRunNodes)) continue;
    // kurone-kito/idd-skill#2926 (round 3 -- Copilot review, PR #2930):
    // count the RAW node list, INCLUDING any `null` entries, not just the
    // live ones filtered below -- a `null` item can mask an ADDITIONAL
    // check-run this defense cannot otherwise identify, so
    // `[validCheckRun, null]` must be treated exactly like two live
    // check-runs (unresolved), never silently trusted as a singleton.
    const suiteWorkflowPath = checkRunNodes.length > 1 ? null : workflowPath;
    // kurone-kito/idd-skill#3256: same ambiguity rule as `suiteWorkflowPath`
    // -- see this function's own doc comment.
    const suiteWorkflowEvent = checkRunNodes.length > 1 ? null : workflowEvent;
    const liveCheckRuns = checkRunNodes.filter(
      (checkRun): checkRun is { detailsUrl?: unknown } => !!checkRun,
    );
    for (const checkRun of liveCheckRuns) {
      out.push({
        detailsUrl: String(checkRun.detailsUrl ?? ''),
        workflowPath: suiteWorkflowPath,
        event: suiteWorkflowEvent,
      });
    }
  }
  return out;
}

/** One page of {@link listCheckRunWorkflowPaths}'s underlying GraphQL
 * connection -- kept a separate function so the loop in
 * {@link fetchCheckRunWorkflowPaths} reads the same way
 * {@link fetchWorkItemUserContentEditsPage} / its own caller do above. */
function fetchCheckRunWorkflowPathsPage(
  deps: GithubProviderAdapterDeps,
  pathsOwner: string,
  pathsRepo: string,
  headSha: string,
  checkName: string,
  after: string | null,
): {
  entries: ProviderCheckRunWorkflowPath[];
  hasNextPage: boolean;
  endCursor: string | null;
} {
  // The per-suite `checkRuns(first:50, ...)` page is deliberately NOT
  // itself paginated: a suite with more than one matching check-run is
  // ALREADY reported fully unresolved by
  // {@link checkRunWorkflowPathsFromSuiteNodes} regardless of the EXACT
  // count beyond one, so a truncated inner page can never turn an
  // unresolved suite into a falsely-trusted one -- only the OUTER
  // check-suite connection (whose total count can legitimately be large,
  // e.g. one suite per Actions workflow file times reruns) needs a real
  // pagination loop.
  const query = `query($owner:String!,$repo:String!,$sha:GitObjectID!,$name:String!,$after:String){
  repository(owner:$owner,name:$repo){
    object(oid:$sha){
      ... on Commit {
        checkSuites(first:100, after:$after){
          nodes{
            workflowRun{ file{ path } event }
            checkRuns(first:50, filterBy:{checkName:$name}){
              nodes{ detailsUrl }
            }
          }
          pageInfo{ hasNextPage endCursor }
        }
      }
    }
  }
}`;
  const apiArgs = [
    'api',
    'graphql',
    ...graphqlHostnameArgs(),
    '-f',
    `query=${query}`,
    '-f',
    `owner=${pathsOwner}`,
    '-f',
    `repo=${pathsRepo}`,
    '-f',
    `sha=${headSha}`,
    '-f',
    `name=${checkName}`,
  ];
  if (after) {
    apiArgs.push('-f', `after=${after}`);
  }
  const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
  assertNoGraphqlErrors(raw, 'listCheckRunWorkflowPaths');
  const parsed = raw as {
    data?: {
      repository?: {
        object?: {
          checkSuites?: {
            nodes?: unknown;
            pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
          } | null;
        } | null;
      } | null;
    };
  };
  const connection = parsed.data?.repository?.object?.checkSuites;
  return {
    entries: checkRunWorkflowPathsFromSuiteNodes(connection?.nodes),
    hasNextPage: connection?.pageInfo?.hasNextPage ?? false,
    endCursor: connection?.pageInfo?.endCursor ?? null,
  };
}

/**
 * Full-walk pagination for {@link ProviderPort.listCheckRunWorkflowPaths}
 * (kurone-kito/idd-skill#2926, round 2 -- Copilot + Codex review, PR
 * #2930): the original `checkSuites(first:100)` alone was not accompanied
 * by pagination, so a commit with more than 100 check suites silently lost
 * coverage the port method's own contract claims to provide, which could
 * downgrade an otherwise-passing required check to identity-unresolved.
 * Mirrors {@link fetchWorkItemUserContentEdits}'s own bounded full-walk
 * loop shape and failure modes (throw past
 * {@link CHECK_RUN_WORKFLOW_PATH_MAX_PAGES}; throw on `hasNextPage` without
 * an `endCursor`) rather than introducing a new pagination idiom.
 */
function fetchCheckRunWorkflowPaths(
  deps: GithubProviderAdapterDeps,
  pathsOwner: string,
  pathsRepo: string,
  headSha: string,
  checkName: string,
): ProviderCheckRunWorkflowPath[] {
  const out: ProviderCheckRunWorkflowPath[] = [];
  let after: string | null = null;
  for (let page = 0; page < CHECK_RUN_WORKFLOW_PATH_MAX_PAGES; page += 1) {
    const result = fetchCheckRunWorkflowPathsPage(
      deps,
      pathsOwner,
      pathsRepo,
      headSha,
      checkName,
      after,
    );
    out.push(...result.entries);
    if (!result.hasNextPage) {
      return out;
    }
    if (!result.endCursor) {
      throw new Error(
        'listCheckRunWorkflowPaths: page reported hasNextPage without endCursor',
      );
    }
    after = result.endCursor;
  }
  throw new Error(
    `listCheckRunWorkflowPaths: exceeded ${CHECK_RUN_WORKFLOW_PATH_MAX_PAGES} check-suite pages`,
  );
}

const HEAD_OBSERVED_AT_MAX_PAGES = 20;

/** One page of {@link ProviderPort.getChangeRequestHeadObservedAt}'s
 * underlying GraphQL connection -- same split-into-a-page-function shape as
 * {@link fetchCheckRunWorkflowPathsPage}. Re-selects `headRefOid` and the
 * queried commit's own `oid` on every page (not only the first) so the
 * caller can detect a HEAD move mid-walk at any point, not only at the
 * start. */
function fetchChangeRequestHeadObservedAtPage(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
  after: string | null,
): {
  headRefOid: string;
  commitOid: string;
  createdAts: string[];
  hasNextPage: boolean;
  endCursor: string | null;
} {
  const query = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      headRefOid
      commits(last:1){
        nodes{
          commit{
            oid
            checkSuites(first:100, after:$after){
              nodes{ createdAt }
              pageInfo{ hasNextPage endCursor }
            }
          }
        }
      }
    }
  }
}`;
  const apiArgs = [
    'api',
    'graphql',
    ...graphqlHostnameArgs(),
    '-f',
    `query=${query}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${number}`,
  ];
  if (after) {
    apiArgs.push('-f', `after=${after}`);
  }
  const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
  assertNoGraphqlErrors(raw, 'getChangeRequestHeadObservedAt');
  const parsed = raw as {
    data?: {
      repository?: {
        pullRequest?: {
          headRefOid?: unknown;
          commits?: {
            nodes?:
              | {
                  commit?: {
                    oid?: unknown;
                    checkSuites?: {
                      nodes?: { createdAt?: unknown }[];
                      pageInfo?: {
                        hasNextPage?: boolean;
                        endCursor?: string | null;
                      };
                    } | null;
                  } | null;
                }[]
              | null;
          } | null;
        } | null;
      } | null;
    };
  };
  const pullRequest = parsed.data?.repository?.pullRequest;
  const commit = pullRequest?.commits?.nodes?.[0]?.commit;
  const checkSuites = commit?.checkSuites;
  return {
    headRefOid: String(pullRequest?.headRefOid ?? ''),
    commitOid: String(commit?.oid ?? ''),
    createdAts: (checkSuites?.nodes ?? [])
      .map((node) => String(node?.createdAt ?? ''))
      .filter((value) => value !== ''),
    hasNextPage: checkSuites?.pageInfo?.hasNextPage ?? false,
    endCursor: checkSuites?.pageInfo?.endCursor ?? null,
  };
}

/**
 * Full-walk pagination for {@link ProviderPort.getChangeRequestHeadObservedAt}
 * (kurone-kito/idd-skill#3253). Mirrors {@link fetchCheckRunWorkflowPaths}'s
 * bounded-loop shape, but deliberately fails closed to `''` instead of
 * throwing -- see that port method's own doc comment for why. A HEAD move
 * detected on ANY page (not only the first) aborts the whole walk with `''`,
 * since a page fetched before the move could otherwise contribute stale
 * check-suite timestamps to the result.
 */
function fetchChangeRequestHeadObservedAt(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
): string {
  try {
    let earliest = '';
    let after: string | null = null;
    // kurone-kito/idd-skill#3253 (Copilot review, PR #3404): a per-page
    // headRefOid === commitOid check alone cannot detect a HEAD move
    // between pages when both values advance together -- page 1 can
    // report sha1/sha1 (internally consistent), then a push lands, and
    // page 2 reports sha2/sha2 (also internally consistent, since each
    // fetch re-reads the PR's now-current headRefOid). Pin the FIRST
    // page's headRefOid and reject any later page whose headRefOid
    // differs from it, in addition to each page's own internal check.
    let firstHeadRefOid: string | null = null;
    for (let page = 0; page < HEAD_OBSERVED_AT_MAX_PAGES; page += 1) {
      const result = fetchChangeRequestHeadObservedAtPage(
        deps,
        owner,
        repo,
        number,
        after,
      );
      if (!result.headRefOid || result.commitOid !== result.headRefOid) {
        return '';
      }
      if (firstHeadRefOid === null) {
        firstHeadRefOid = result.headRefOid;
      } else if (result.headRefOid !== firstHeadRefOid) {
        return '';
      }
      for (const createdAt of result.createdAts) {
        if (!earliest || createdAt < earliest) {
          earliest = createdAt;
        }
      }
      if (!result.hasNextPage) {
        return earliest;
      }
      if (!result.endCursor) {
        return '';
      }
      after = result.endCursor;
    }
    return '';
  } catch {
    return '';
  }
}

function fetchWorkItemUserContentEditsPage(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
  before: string | null,
): {
  nodes: { editedAt?: unknown; editor?: { login?: unknown } | null }[];
  hasPreviousPage: boolean;
  startCursor: string | null;
} {
  const query = `query($owner:String!,$repo:String!,$number:Int!,$before:String){
  repository(owner:$owner,name:$repo){
    issue(number:$number){
      userContentEdits(last:100, before:$before){
        pageInfo { hasPreviousPage startCursor }
        nodes { editedAt editor { login } }
      }
    }
  }
}`;
  const apiArgs = [
    'api',
    'graphql',
    ...graphqlHostnameArgs(),
    '-f',
    `query=${query}`,
    '-f',
    `owner=${owner}`,
    '-f',
    `repo=${repo}`,
    '-F',
    `number=${number}`,
  ];
  // Omit the `before` variable entirely on the first page (rather than
  // passing an empty-string `-f before=`, which GraphQL would treat as a
  // literal empty-string cursor, not "unset") -- mirrors
  // getWorkItemClosingPullRequestsPage's own `after` handling below.
  if (before) {
    apiArgs.push('-f', `before=${before}`);
  }
  const parsed = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS)) as {
    data?: {
      repository?: {
        issue?: {
          userContentEdits?: {
            pageInfo?: {
              hasPreviousPage?: unknown;
              startCursor?: unknown;
            } | null;
            nodes?:
              | { editedAt?: unknown; editor?: { login?: unknown } | null }[]
              | null;
          } | null;
        } | null;
      } | null;
    };
    errors?: { message?: unknown }[];
  };
  assertNoGraphqlErrors(parsed, 'userContentEdits lookup');
  // Codex review, PR #2836: reject an absent connection/nodes array
  // instead of defaulting to `[]` -- a null `issue` (deleted/
  // inaccessible between the earlier REST fetch and this call), a null
  // `userContentEdits`, or a payload missing `nodes` entirely are all
  // genuine read failures, indistinguishable from "zero edits" if
  // silently coerced to an empty array. Every caller of this method
  // already treats a throw as "anchor unknown" and degrades accordingly
  // (never falling back to a bare `created_at` anchor) -- swallowing
  // this case here would silently reintroduce that exact failure mode
  // one layer down.
  const connection = parsed.data?.repository?.issue?.userContentEdits;
  if (!connection || !Array.isArray(connection.nodes)) {
    throw new Error(
      'userContentEdits: issue, connection, or nodes is null/absent',
    );
  }
  return {
    nodes: connection.nodes,
    hasPreviousPage: connection.pageInfo?.hasPreviousPage === true,
    startCursor:
      typeof connection.pageInfo?.startCursor === 'string'
        ? connection.pageInfo.startCursor
        : null,
  };
}

/** #2767 (Codex/CodeRabbit review, PR #2840): the `trustedEditor` signal
 * requires every recorded editor to be trusted, so a single `last:100`
 * page silently dropped an untrusted editor beyond the most recent 100
 * edits -- exactly the laundering path the signal exists to block. Pages
 * backward via `before:`/`hasPreviousPage` until the full connection is
 * read, bounded by {@link USER_CONTENT_EDITS_MAX_PAGES}. Each individual
 * page is itself chronologically ascending (GitHub's own connection
 * order), but backward pagination reads the *newest* page first --
 * appending each successively older page after the previous one would
 * leave the newest edits first and the oldest last overall, breaking
 * {@link ProviderPort.getWorkItemUserContentEdits}'s documented ascending
 * contract (Copilot review, PR #2840); sort by `editedAt` below rather
 * than weaken that contract to match the pagination order. */
function fetchWorkItemUserContentEdits(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
): ProviderUserContentEdit[] {
  const allNodes: {
    editedAt?: unknown;
    editor?: { login?: unknown } | null;
  }[] = [];
  let before: string | null = null;
  for (let page = 0; page < USER_CONTENT_EDITS_MAX_PAGES; page += 1) {
    const result = fetchWorkItemUserContentEditsPage(
      deps,
      owner,
      repo,
      number,
      before,
    );
    allNodes.push(...result.nodes);
    if (!result.hasPreviousPage) {
      return allNodes
        .filter(
          (
            node,
          ): node is {
            editedAt: string;
            editor?: { login?: unknown } | null;
          } => typeof node?.editedAt === 'string',
        )
        .map((node) => ({
          editedAt: node.editedAt,
          editorLogin:
            typeof node.editor?.login === 'string' ? node.editor.login : null,
        }))
        .sort(
          (left, right) =>
            Date.parse(left.editedAt) - Date.parse(right.editedAt),
        );
    }
    if (!result.startCursor) {
      throw new Error(
        'userContentEdits: hasPreviousPage is true but startCursor is absent',
      );
    }
    before = result.startCursor;
  }
  throw new Error(
    `userContentEdits: exceeded ${USER_CONTENT_EDITS_MAX_PAGES} pages without reaching the start of the connection`,
  );
}

/**
 * #2460: synchronous bounded sleep via `Atomics.wait` on a throwaway
 * `SharedArrayBuffer` -- the same technique `advisory-convergence.mts`,
 * `clone-lock.mts`, and `rerun-advisory-convergence.mts` each already
 * duplicate locally rather than switching to `async`/`await` (the existing
 * `withBoundedRetry` in `gh-exec.mts` is `Promise`-returning and would force
 * every synchronous caller of {@link ProviderPort.postWorkItemComment} --
 * and the whole `ProviderPort` interface -- to become async for one retry
 * loop). Duplicated here as this one-line function, mirroring that same
 * established precedent, rather than adding new cross-file coupling.
 */
function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

const POST_WORK_ITEM_COMMENT_TOTAL_ATTEMPTS = 3;
const POST_WORK_ITEM_COMMENT_BASE_DELAY_MS = 200;

/**
 * #3275: statuses that cannot succeed on retry -- the write is known NOT to
 * have landed (bad credentials, target gone, or a validation failure the
 * next identical attempt would repeat), so retrying only burns the bounded
 * attempt budget. Deliberately excludes every ambiguous shape (`5xx`, a
 * `403` secondary rate limit, or no derivable status at all, e.g. a
 * timeout/transport error) -- those may have landed server-side and must
 * go through the duplicate-check path in
 * {@link postWorkItemCommentWithRetry} instead of failing immediately.
 */
const POST_WORK_ITEM_COMMENT_NON_RETRYABLE_STATUSES = new Set([401, 404, 422]);

/**
 * #3275: upper bound on how long a single retry wait may honor a failed
 * POST's `Retry-After` (or rate-limit-reset) hint. `sleepSync` blocks the
 * whole process, so a multi-minute secondary-rate-limit reset must not be
 * slept through inline -- above this cap,
 * {@link postWorkItemCommentWithRetry} fails closed with
 * {@link PostWorkItemCommentNotVerifiedError} instead of sleeping.
 */
const POST_WORK_ITEM_COMMENT_MAX_RETRY_AFTER_MS = 5000;

/**
 * #2460: the issues-comments POST endpoint is not idempotent -- each
 * successful call creates a new comment -- so a bare retry-on-any-failure
 * risks posting the same marker twice when a failure is ambiguous (the
 * write landed server-side, but the client never saw a successful
 * response; observed live as a one-off transient failure whose very next
 * unrelated API call succeeded). Before every retry, re-read the full
 * (paginated) comment history for an exact-body match: found means the
 * prior attempt actually landed, so return that comment instead of posting
 * again; not found means the prior attempt genuinely failed, so back off
 * and retry the POST. This scan is best-effort only for a malformed row --
 * a stray non-object entry among the rows is skipped, never treated as a
 * scan failure -- but a genuine failure to fetch/paginate the comment
 * history at all (#3275) is now distinguished from that "no match found"
 * outcome, since the caller must not retry blindly when it cannot prove
 * the previous attempt didn't land. Requests the maximum page size
 * (Copilot review, #2504) to bound pagination overhead on a
 * heavily-commented issue/PR.
 */
type DuplicateCommentCheckOutcome =
  | { kind: 'match'; comment: ProviderPostedComment }
  | { kind: 'no-match' }
  | { kind: 'check-failed'; cause: unknown };

function findRecentExactBodyMatch(
  deps: GithubProviderAdapterDeps,
  repoPath: string,
  number: number,
  body: string,
): DuplicateCommentCheckOutcome {
  // The whole read-and-scan is wrapped in one try/catch, not just the
  // `ghApiJson` call: a malformed `rows` value (non-iterable, or a row
  // whose shape trips an unexpected exception while scanning) must be
  // classified `check-failed` the same way a transport failure is --
  // never let it escape uncaught and skip the caller's own
  // not-verified handling (Copilot review, #2504; regression caught by
  // code review, #3275).
  try {
    const rows = deps.ghApiJson(
      `${repoPath}/issues/${number}/comments?per_page=100`,
      { paginate: true },
    ) as { id?: unknown; body?: unknown; html_url?: unknown }[];
    let newest: { id: number; htmlUrl: string } | null = null;
    for (const row of rows) {
      if (row === null || typeof row !== 'object') {
        continue;
      }
      if (String(row.body ?? '') !== body) {
        continue;
      }
      const id = Number(row.id);
      const htmlUrl = String(row.html_url ?? '');
      // Same shape requirement as the fresh-POST path below -- a match
      // with no usable id/html_url is not a usable result, so keep
      // scanning instead of returning a comment the caller couldn't
      // act on.
      if (!Number.isInteger(id) || id <= 0 || htmlUrl === '') {
        continue;
      }
      // Comments come back in ascending creation order; keep the last
      // (most recent) exact-body match in the unlikely event more than
      // one exists.
      newest = { id, htmlUrl };
    }
    return newest ? { kind: 'match', comment: newest } : { kind: 'no-match' };
  } catch (cause) {
    return { kind: 'check-failed', cause };
  }
}

/**
 * #2460 (Copilot review, #2504): a malformed-but-200 POST response is a
 * shape bug, not a transport blip -- retrying it is unlikely to help, and
 * doing so anyway risks a double-post if the best-effort dedupe read
 * ({@link findRecentExactBodyMatch}) itself fails. A dedicated error class
 * lets {@link postWorkItemCommentWithRetry}'s catch block recognize this
 * case and fail fast instead of consuming the remaining bounded attempts.
 */
class MalformedPostWorkItemCommentResponseError extends Error {}

/**
 * #3435: a successful POST whose stored `body` differs from the body this
 * process sent is an environment mutation, not a transient failure.
 * Retrying cannot undo it, and {@link findRecentExactBodyMatch}'s exact
 * match can never recognize the mutated comment, so a retry would post
 * another mismatched duplicate. Fail once, with the created comment's
 * coordinates, and do not strip or normalize the stored text.
 */
class PostWorkItemCommentBodyMismatchError extends Error {}

/**
 * #3275: thrown instead of retrying when a possibly-landed POST failure's
 * outcome could not be confirmed -- either the duplicate-body re-read
 * itself failed (so neither "it landed" nor "it didn't" can be proven), or
 * the failure carried a `Retry-After`/rate-limit-reset wait longer than
 * {@link POST_WORK_ITEM_COMMENT_MAX_RETRY_AFTER_MS}. The caller must re-read
 * live state before acting again rather than assume either outcome.
 */
class PostWorkItemCommentNotVerifiedError extends Error {}

/**
 * #3275: extract the JSON body from a `gh api --include` response, which
 * prefixes the body with an HTTP status line and header block separated by
 * a blank line. Tolerates a bare JSON body with no header envelope at all
 * -- used both by tests that mock a plain successful response directly and
 * by any other caller shape that never received the `--include` envelope
 * -- by treating the whole trimmed text as the body when it doesn't start
 * with an HTTP status line. The headers themselves are not needed here on
 * the success path; a failed attempt's headers (for `Retry-After`) are
 * read separately by {@link deriveRetryAfterMs}, from the thrown error's
 * own captured stderr/stdout text.
 *
 * Deliberately not reusing `gh-exec.mts`'s existing
 * `ghApiJsonWithHeaders`/`parseIncludedGhApiResponse`: that pair is
 * success-only -- `execFileSync` throws before it can return headers for a
 * FAILED request, which is exactly the case this module needs headers
 * for (a `Retry-After` on an ambiguous 5xx/403 failure) -- and it isn't
 * exported for reuse. Doing so would mean exporting a private helper and
 * reshaping every existing `postWorkItemComment` test's `ghText` mock
 * shape; not worth it for this bug-fix-scoped change (code review,
 * #3275).
 */
function extractIncludedResponseBody(raw: string): string {
  const trimmed = raw.trim();
  if (!/^HTTP\/\d(?:\.\d)?\s+\d{3}\b/.test(trimmed)) {
    return trimmed;
  }
  const sections = trimmed.split(/\r?\n\r?\n/);
  return sections.pop()?.trim() ?? '';
}

/**
 * #3275: best-effort `Retry-After` (seconds) or rate-limit-reset
 * (`x-ratelimit-reset` epoch seconds, only when paired with
 * `x-ratelimit-remaining: 0`) extraction from a failed POST's captured
 * output. Scans the same combined stderr/stdout/message text
 * {@link ghErrorText} already assembles -- a `gh api --include` failure
 * response's headers may surface on either stream depending on `gh`
 * version -- so this works whether or not the header block survived as a
 * clean `--include` envelope. Returns `null` when no wait is derivable,
 * letting the caller fall back to the existing fixed jittered backoff.
 */
function deriveRetryAfterMs(error: unknown, nowMs: number): number | null {
  const text = ghErrorText(error);
  if (!text) {
    return null;
  }
  const retryAfterMatch = text.match(/^retry-after:\s*(\d+)\s*$/im);
  if (retryAfterMatch) {
    return Number.parseInt(retryAfterMatch[1], 10) * 1000;
  }
  const remainingIsZero = /^x-ratelimit-remaining:\s*0\s*$/im.test(text);
  const resetMatch = text.match(/^x-ratelimit-reset:\s*(\d+)\s*$/im);
  if (remainingIsZero && resetMatch) {
    return Math.max(0, Number.parseInt(resetMatch[1], 10) * 1000 - nowMs);
  }
  return null;
}

/**
 * #2460 / #3275: POST a work-item (issue/PR) comment with a bounded retry
 * against transient `gh` failures. A failure is classified first via
 * {@link deriveGhHttpStatus}: `401`/`404`/`422` cannot succeed on retry. On
 * the first attempt they fail immediately with the original error (nothing
 * was sent), with no re-read and no further attempt; on a later attempt an
 * earlier one may have landed, so they stop the retries and go through the
 * final duplicate check, and the error thrown is the earlier failure, never
 * the 401/404/422 (#4171). Every other failure (a `5xx`, a `403` secondary
 * rate limit, or no derivable status at all, e.g. a timeout/transport
 * error) may have landed server-side, so the next attempt only proceeds after
 * {@link findRecentExactBodyMatch} proves no duplicate exists -- a
 * duplicate returns it instead of posting again, and a failed re-read
 * throws {@link PostWorkItemCommentNotVerifiedError} instead of guessing.
 * A `Retry-After`/rate-limit-reset hint on the failure
 * ({@link deriveRetryAfterMs}) is honored before that next attempt, capped
 * at {@link POST_WORK_ITEM_COMMENT_MAX_RETRY_AFTER_MS} -- above the cap,
 * this also throws {@link PostWorkItemCommentNotVerifiedError} rather than
 * blocking the process for the full wait. Once every attempt is
 * exhausted, one final {@link findRecentExactBodyMatch} check runs before
 * giving up -- the last attempt's own failure is just as ambiguous as any
 * earlier one, so this confirms whether it actually landed instead of
 * throwing a plain "all attempts failed" error that could tempt a caller
 * into re-posting the same marker (code review, #3275). Also validates the
 * response shape before treating the marker as posted (catches a
 * 200-with-malformed-body edge case a bare retry would not -- see
 * {@link MalformedPostWorkItemCommentResponseError}). A usable
 * id/`html_url` whose stored `body` differs from the argument fails the
 * same way, via {@link PostWorkItemCommentBodyMismatchError} (#3435) --
 * checked only after the malformed-shape test, so a missing id stays
 * that error.
 */
function postWorkItemCommentWithRetry(
  deps: GithubProviderAdapterDeps,
  repoPath: string,
  number: number,
  body: string,
): ProviderPostedComment {
  const sleep = deps.sleepSync ?? sleepSync;
  const now = deps.now ?? Date.now;
  let lastError: unknown;
  for (
    let attempt = 1;
    attempt <= POST_WORK_ITEM_COMMENT_TOTAL_ATTEMPTS;
    attempt += 1
  ) {
    if (attempt > 1) {
      const existing = findRecentExactBodyMatch(deps, repoPath, number, body);
      if (existing.kind === 'match') {
        return existing.comment;
      }
      if (existing.kind === 'check-failed') {
        throw new PostWorkItemCommentNotVerifiedError(
          `postWorkItemComment: POST to ${repoPath}/issues/${number} may have landed but the duplicate-body re-read failed; not verified, not retrying: ${String(lastError)}`,
        );
      }
      const retryAfterMs = deriveRetryAfterMs(lastError, now());
      if (
        retryAfterMs !== null &&
        retryAfterMs > POST_WORK_ITEM_COMMENT_MAX_RETRY_AFTER_MS
      ) {
        throw new PostWorkItemCommentNotVerifiedError(
          `postWorkItemComment: POST to ${repoPath}/issues/${number} carried a Retry-After wait of ${retryAfterMs}ms, exceeding the ${POST_WORK_ITEM_COMMENT_MAX_RETRY_AFTER_MS}ms cap; not verified, not retrying: ${String(lastError)}`,
        );
      }
      sleep(
        retryAfterMs ??
          POST_WORK_ITEM_COMMENT_BASE_DELAY_MS * (attempt - 1) +
            Math.random() * POST_WORK_ITEM_COMMENT_BASE_DELAY_MS,
      );
    }
    try {
      const out = deps.ghText(
        [
          'api',
          '--method',
          'POST',
          `${repoPath}/issues/${number}/comments`,
          '--input',
          '-',
          '--include',
        ],
        { input: JSON.stringify({ body }) },
      );
      const responseBody = extractIncludedResponseBody(out);
      const parsed = JSON.parse(responseBody) as {
        id?: unknown;
        html_url?: unknown;
        body?: unknown;
      };
      const id = Number(parsed.id);
      const htmlUrl = String(parsed.html_url ?? '');
      if (!Number.isInteger(id) || id <= 0 || htmlUrl === '') {
        throw new MalformedPostWorkItemCommentResponseError(
          `postWorkItemComment: malformed POST response for ${repoPath}/issues/${number} (missing id/html_url)`,
        );
      }
      // #3435: compare only after id/html_url are usable. A missing
      // `body` is `''` and therefore a mismatch, matching a stored
      // comment that does not equal the payload this process sent.
      if (String(parsed.body ?? '') !== body) {
        throw new PostWorkItemCommentBodyMismatchError(
          `postWorkItemComment: stored body does not match the body sent for ${repoPath}/issues/${number} (comment id ${id}, ${htmlUrl})`,
        );
      }
      return { id, htmlUrl };
    } catch (error) {
      if (
        error instanceof MalformedPostWorkItemCommentResponseError ||
        error instanceof PostWorkItemCommentBodyMismatchError
      ) {
        throw error;
      }
      // #3586: host-local load control refused this POST before any request
      // was sent, so it is not an ambiguous write. On the first attempt
      // nothing at all was sent: no duplicate re-read, no retry. After an
      // earlier failure that may have landed, stop posting and confirm that
      // earlier attempt once through the final duplicate check below;
      // `lastError` stays the earlier failure, so the error finally thrown
      // never claims that nothing was sent.
      if (isNotDispatchedRefusal(error)) {
        if (attempt === 1) throw error;
        break;
      }
      const status = deriveGhHttpStatus(error);
      if (
        status !== null &&
        POST_WORK_ITEM_COMMENT_NON_RETRYABLE_STATUSES.has(status)
      ) {
        // #4171: only a first attempt's 401/404/422 proves that nothing
        // landed. After an earlier failure that may have landed, stop
        // posting and confirm that attempt through the final duplicate
        // check below, as a later refusal does; `lastError` stays the
        // earlier failure, so the error finally thrown never carries a
        // status that reads as "nothing was sent".
        if (attempt === 1) throw error;
        break;
      }
      lastError = error;
    }
  }
  // #3275 (code review): every failure reaching this point already passed
  // the non-retryable-status check above without throwing, so it is
  // necessarily a "may have landed" failure -- the same ambiguity the rest
  // of this function exists to resolve. Reusing "throw the last error and
  // give up" here without one final duplicate check would silently
  // reintroduce that ambiguity for the LAST attempt specifically: a caller
  // that sees this exception and (incorrectly) assumes nothing was posted
  // could still re-post the same marker if this final attempt actually
  // landed. Confirm one way or the other before giving up.
  const finalCheck = findRecentExactBodyMatch(deps, repoPath, number, body);
  if (finalCheck.kind === 'match') {
    return finalCheck.comment;
  }
  if (finalCheck.kind === 'check-failed') {
    throw new PostWorkItemCommentNotVerifiedError(
      `postWorkItemComment: POST to ${repoPath}/issues/${number} may have landed but the final duplicate-body re-read failed; not verified: ${String(lastError)}`,
    );
  }
  // Copilot review, #2504: `lastError` is `unknown` -- a non-`Error` thrown
  // by `deps.ghText`/`JSON.parse` (a string, `undefined`, ...) would make
  // downstream handling/logging inconsistent. Always throw a real `Error`.
  throw lastError instanceof Error
    ? lastError
    : new Error(
        `postWorkItemComment: all ${POST_WORK_ITEM_COMMENT_TOTAL_ATTEMPTS} attempts failed for ${repoPath}/issues/${number}: ${String(lastError)}`,
      );
}

/** #2267: {@link GithubProviderAdapterDeps.ghText}, swallowing any failure
 * and returning `''` instead -- the injectable-`deps` equivalent of
 * `gh-exec.mts`'s own module-level `safeGhText`, needed here so a unit test
 * can still assert the exact command shape of a never-throw method without
 * spawning a real `gh` process. */
function safeGhTextLocal(
  deps: GithubProviderAdapterDeps,
  args: string[],
  options: GhTextOptions = {},
): string {
  try {
    return deps.ghText(args, options);
  } catch {
    return '';
  }
}

/** #2267: run a governance-style read (branch rules, branch protection,
 * ruleset detail), discriminating a masked `404` (see
 * {@link ProviderGovernanceReadOutcome}'s doc comment) from a real value.
 * Any non-404 failure rethrows unchanged. */
function fetchGovernanceOutcome<T>(
  fetchJson: () => T,
): ProviderGovernanceReadOutcome<T> {
  try {
    return { outcome: 'ok', value: fetchJson() };
  } catch (error) {
    if (deriveGhHttpStatus(error) === 404) {
      return { outcome: 'not-found' };
    }
    throw error;
  }
}

/** Raw GraphQL review-thread comment node, as returned regardless of which
 * optional fields (`url`, `pullRequestReview`) the caller's fragment
 * requested. */
interface RawThreadCommentNode {
  body?: unknown;
  url?: unknown;
  createdAt?: unknown;
  updatedAt?: unknown;
  author?: { login?: unknown; __typename?: unknown } | null;
  pullRequestReview?: { id?: unknown } | null;
  databaseId?: unknown;
  /** #3246: present only when the caller's own fragment selects it. */
  lastEditedAt?: unknown;
  /** #3269: the comment's own GraphQL node id, present only when the
   * caller's own fragment selects `id`. */
  id?: unknown;
}

/** Raw GraphQL review-thread node, as {@link fetchReviewThreadsGeneric}
 * returns it -- always carries `id` (needed for per-thread comment-page
 * continuation) regardless of whether the caller's own return shape
 * exposes it. */
interface RawThreadNode {
  id: string;
  isResolved: boolean | null;
  /** The login of the thread's `resolvedBy` user, `null` when GitHub reports
   * none or the login is not a non-empty string. Every caller of
   * {@link fetchReviewThreadsGeneric} fetches it, but only
   * `listChangeRequestReviewThreadsWithComments` and
   * `listChangeRequestReviewThreadsWithAuthorType` return it. */
  resolvedByLogin: string | null;
  path: string | null;
  comments: RawThreadCommentNode[];
}

interface RawPageInfo {
  hasNextPage?: boolean;
  endCursor?: string | null;
}

/**
 * #2267: shared full-walk pagination for the three distinct
 * `reviewThreads` queries this migration needs
 * ({@link ProviderPort.listChangeRequestReviewThreadsWithComments},
 * {@link ProviderPort.listChangeRequestReviewThreadsExtended},
 * {@link ProviderPort.listChangeRequestReviewThreadCommentIds}) --
 * `commentFieldsFragment` selects each method's own distinct comment field
 * set (see each port method's doc comment for why they stay separate
 * types); this helper only shares the two-level pagination walk (outer
 * `reviewThreads` cursor, inner per-thread `comments` cursor via a
 * `node(id)` continuation query), which is identical machinery across all
 * three. Always requests the thread `id` internally (continuation needs
 * it) even for a caller whose own return shape omits it. Throws on a page
 * that reports `hasNextPage` without an `endCursor`, at either level --
 * preserves `resolve-review-thread.mts`'s and
 * `pre-merge-readiness.mts`'s existing fail-fast-on-malformed-page
 * behavior (a malformed payload would otherwise silently undercount
 * threads or comments).
 */
function fetchReviewThreadsGeneric(
  deps: GithubProviderAdapterDeps,
  owner: string,
  repo: string,
  number: number,
  commentFieldsFragment: string,
): RawThreadNode[] {
  const outerQuery = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      reviewThreads(first:100,after:$cursor){
        nodes {
          id
          isResolved
          resolvedBy { login }
          path
          comments(first:100) {
            nodes { ${commentFieldsFragment} }
            pageInfo { hasNextPage endCursor }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
  const continuationQuery = `query($id:ID!,$cursor:String){
  node(id:$id){
    ... on PullRequestReviewThread{
      comments(first:100,after:$cursor){
        nodes { ${commentFieldsFragment} }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
  function runQuery(apiArgs: string[]): unknown {
    const parsed = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
    assertNoGraphqlErrors(parsed, 'review thread lookup');
    return parsed;
  }
  function walkThreadComments(
    threadId: string,
    firstPageNodes: RawThreadCommentNode[],
    firstPageInfo: RawPageInfo | undefined,
  ): RawThreadCommentNode[] {
    const comments = [...firstPageNodes];
    let pageInfo = firstPageInfo;
    while (pageInfo?.hasNextPage) {
      if (!pageInfo.endCursor) {
        throw new Error(
          `fetchReviewThreadsGeneric: comment page reported hasNextPage without endCursor for thread ${threadId}`,
        );
      }
      const parsed = runQuery([
        'api',
        'graphql',
        ...graphqlHostnameArgs(),
        '-f',
        `query=${continuationQuery}`,
        '-f',
        `id=${threadId}`,
        '-f',
        `cursor=${pageInfo.endCursor}`,
      ]) as {
        data?: {
          node?: {
            comments?: {
              nodes?: RawThreadCommentNode[];
              pageInfo?: RawPageInfo;
            } | null;
          } | null;
        };
      };
      const nextComments = parsed.data?.node?.comments;
      comments.push(...(nextComments?.nodes ?? []));
      pageInfo = nextComments?.pageInfo;
    }
    return comments;
  }
  const threads: RawThreadNode[] = [];
  let cursor: string | null = null;
  while (true) {
    const apiArgs = [
      'api',
      'graphql',
      ...graphqlHostnameArgs(),
      '-f',
      `query=${outerQuery}`,
      '-f',
      `owner=${owner}`,
      '-f',
      `repo=${repo}`,
      '-F',
      `number=${number}`,
    ];
    if (cursor) {
      apiArgs.push('-f', `cursor=${cursor}`);
    }
    const parsed = runQuery(apiArgs) as {
      data?: {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: {
                id?: unknown;
                isResolved?: unknown;
                resolvedBy?: { login?: unknown } | null;
                path?: unknown;
                comments?: {
                  nodes?: RawThreadCommentNode[];
                  pageInfo?: RawPageInfo;
                } | null;
              }[];
              pageInfo?: RawPageInfo;
            } | null;
          } | null;
        } | null;
      };
    };
    const connection = parsed.data?.repository?.pullRequest?.reviewThreads;
    for (const node of connection?.nodes ?? []) {
      const threadId = String(node.id ?? '');
      threads.push({
        id: threadId,
        isResolved:
          typeof node.isResolved === 'boolean' ? node.isResolved : null,
        resolvedByLogin:
          typeof node.resolvedBy?.login === 'string' &&
          node.resolvedBy.login !== ''
            ? node.resolvedBy.login
            : null,
        path: node.path == null ? null : String(node.path),
        comments: walkThreadComments(
          threadId,
          node.comments?.nodes ?? [],
          node.comments?.pageInfo,
        ),
      });
    }
    const pageInfo = connection?.pageInfo;
    if (!pageInfo?.hasNextPage) {
      break;
    }
    if (!pageInfo.endCursor) {
      throw new Error(
        `fetchReviewThreadsGeneric: thread page reported hasNextPage without endCursor for PR #${number}`,
      );
    }
    cursor = pageInfo.endCursor;
  }
  return threads;
}

// The helper below backs getWorkItemForTraversalAsync only, wrapping a
// failed `gh` invocation into a normalized shape for the shared
// classifyInaccessibleIssueLookup() classifier (gh-http-status.mts) --
// preserving the retry-skip classification (#1394) the
// statusToCategory/ProviderError classification above cannot express: it
// maps 410/451 to 'validation', not the same bucket as 403. This used to
// be a verbatim port of discover-roadmap-graph.mts's pre-migration
// resolveGhExitStatus/wrapGhFailure/isNotFoundIssueLookupError/
// isInaccessibleIssueLookupError, which classified on the child-process
// exit status -- always `1` for every gh HTTP failure, so that branch
// could never fire (#3335). It now derives the real status from gh's own
// stderr/stdout text via the shared classifier instead, matching
// discover-readiness-check.mts's isInaccessibleIssueLookupError.

/** Safe to interpolate into a message: a signal name or an error code such as
 * `SIGKILL` or `ENOENT`, never free text (#3682). */
const TRANSPORT_EVIDENCE_TEXT = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * The exit evidence of a failed `gh` child process (#3682): the first safe
 * integer among `status` and a numeric `code`, else a safe string `code`
 * (for example `ENOENT`) as text only, plus the signal name and whether the
 * process was killed. Node's async `execFile` reports a timeout as
 * `{ code: null, signal: 'SIGTERM', killed: true }`, so `code` alone cannot
 * tell a kill from a failed lookup. `killed` is true only when Node itself
 * sent the signal (a timeout), so a process killed from outside shows its
 * signal with `killed: false`. A field that is absent or not of the expected
 * type renders as `unknown` (the status), `none` (the signal) or `false`
 * (the killed flag), never as a value.
 */
function readTransportExit(error: unknown): {
  status: number | null;
  statusText: string;
  signal: string | null;
  killed: boolean;
} {
  const source = error as {
    status?: unknown;
    code?: unknown;
    signal?: unknown;
    killed?: unknown;
  } | null;
  const numeric = [source?.status, source?.code].find(
    (value): value is number =>
      typeof value === 'number' && Number.isSafeInteger(value),
  );
  const codeText =
    typeof source?.code === 'string' &&
    TRANSPORT_EVIDENCE_TEXT.test(source.code)
      ? source.code
      : null;
  const signal =
    typeof source?.signal === 'string' &&
    TRANSPORT_EVIDENCE_TEXT.test(source.signal)
      ? source.signal
      : null;
  return {
    status: numeric ?? null,
    statusText:
      numeric === undefined ? (codeText ?? 'unknown') : String(numeric),
    signal,
    killed: source?.killed === true,
  };
}

/**
 * Wraps a failed `gh` error into a normalized `{ stderr, stdout }` shape
 * the shared classifier re-derives its status and wording classification
 * from. Returns `''` on a genuine 404 (`getWorkItemForTraversalAsync`
 * treats "not found" as an empty successful lookup, not a thrown error);
 * otherwise re-throws with the *original* error's real `stderr`/`stdout`
 * streams preserved **separately and verbatim** (never flattened together
 * with `.message` into a single field), so a status or wording match
 * embedded in either stream still classifies correctly once re-derived
 * from the wrapped error.
 *
 * Deliberately keeps `args` (the `repos/{owner}/{repo}/issues/{n}`
 * endpoint) out of `.stderr`/`.stdout` entirely, using it only inside
 * `.message` -- a human-readable summary the shared classifier's wording
 * check never reads once either real stream is non-empty
 * (`classifyInaccessibleIssueLookup`'s stream-preferring text getter,
 * gh-http-status.mts). Without this separation, an owner/repo name that
 * happens to contain "visibility" could false-positive the 403 wording
 * check and silently downgrade an unrelated 403 (e.g. a secondary rate
 * limit) instead of retrying it -- first found folded into `.message` via
 * a hand-built prefix (CodeRabbit review), then found again once Node's
 * own `execFile`/`ghTextAsync` rejection shape was accounted for: its
 * `.message` is synthesized as `Command failed: <full command line>\n
 * <stderr>`, so it always embeds the endpoint regardless of what this
 * function constructs, unless the wording check is kept off `.message`
 * whenever real stream text exists (Copilot review, #3335).
 */
function wrapTraversalGhFailure(error: unknown, args: string[]): string {
  // A load-control refusal carries no stderr to copy and must stay
  // recognizable to the retry loop, so it is rethrown as is.
  if (isNotDispatchedRefusal(error)) throw error;
  if (classifyInaccessibleIssueLookup(error) === 'not-found') {
    return '';
  }
  const candidate = error as { stderr?: unknown; stdout?: unknown } | null;
  const stderr = candidate?.stderr == null ? '' : String(candidate.stderr);
  const stdout = candidate?.stdout == null ? '' : String(candidate.stdout);
  const summary =
    ghErrorText(error).trim() ||
    `gh ${args.join(' ')} failed with no diagnostic output`;
  // #3682: an empty-stderr failure used to surface with nothing to tell a
  // throttle, a 5xx, a killed process or a reset apart. The exit evidence
  // goes on its OWN line: `deriveGhHttpStatus` anchors some patterns
  // (`^gh: HTTP NNN$`, `^HTTP NNN ...(url)$`) to a whole line of `.message`
  // when both streams are empty, and a same-line suffix would change how such
  // a failure classifies and so whether it is retried.
  const exit = readTransportExit(error);
  const wrapped = new Error(
    `${summary}\n[exit status: ${exit.statusText}; signal: ${exit.signal ?? 'none'}; killed: ${exit.killed}]`,
  );
  // Kept verbatim and separate from the message for the classifier, but
  // hidden like every other rebuilt error (#3598): an uncaught error no
  // longer prints the captured streams a second time, and the message
  // already carries the stderr text. `status`, `signal` and `killed` (#3682)
  // carry the same evidence the message suffix shows.
  for (const [key, value] of [
    ['stderr', stderr],
    ['stdout', stdout],
    ['status', exit.status],
    ['signal', exit.signal],
    ['killed', exit.killed],
  ] as const) {
    Object.defineProperty(wrapped, key, {
      value,
      enumerable: false,
      configurable: true,
      writable: true,
    });
  }
  throw preserveTransportEvidence(wrapped, error);
}

// #1449: explicit above the promisified execFile's 1 MiB default, applied
// PER STREAM. The two traversal hot-path callers (a single GitHub issue's
// REST JSON -- body capped at 64 KiB by GitHub -- and a paginated 100-node
// sub-issue GraphQL page) stay far below this; 10 MiB per stream is a
// generous ceiling bounding worst-case memory rather than accepting
// unbounded accumulation (Copilot review, #1463).
const GH_ASYNC_MAX_BUFFER = 10 * 1024 * 1024;

// #5149: the base-file read in the scope-overrun audit. The contents API
// returns base64 inside a JSON envelope, so a file near the API limit (about
// 729 KB at the base for tests/pre-merge-readiness.test.mts) can exceed
// Node's 1 MiB default. 4 MiB covers that envelope with headroom.
const CONTENTS_READ_MAX_BUFFER = 4 * 1024 * 1024;
/** The largest file whose exact bytes {@link getRepositoryFileBytesAtRef} reads. */
const RAW_FILE_BYTES_LIMIT = 104_857_600;

/**
 * Transport primitives {@link createGithubProviderAdapter} calls, injectable
 * so a unit test can assert the exact `gh` command/API argument shape each
 * port method builds without spawning a real `gh` process (AC: "GitHub
 * adapter tests cover the existing command/API argument and response
 * shapes"). Defaults to the real `gh-exec.mts` functions.
 */
export interface GithubProviderAdapterDeps {
  ghText: typeof ghText;
  ghApiJson: typeof ghApiJson;
  resolveViewerLogin: typeof ghExecResolveViewerLogin;
  /** Backs the three traversal-only `*Async` methods (step 12, #2266). */
  ghTextAsync: typeof ghTextAsync;
  /**
   * Backs {@link ProviderPort.getRepositoryFileBytesAtRef}'s raw read (#5341).
   * Required, so a test that builds its own deps must set it, and the default
   * in its fake throws rather than calling real `gh`.
   */
  ghBytesUnbounded: typeof ghBytesUnbounded;
  /**
   * Backs {@link postWorkItemCommentWithRetry}'s backoff (#2460). Optional
   * so existing deps overrides that predate this field keep compiling;
   * defaults to the real `Atomics.wait`-based {@link sleepSync}. Inject a
   * no-op in tests to keep them fast.
   */
  sleepSync?: (ms: number) => void;
  /**
   * Backs {@link postWorkItemCommentWithRetry}'s rate-limit-reset-based
   * `Retry-After` derivation (#3275). Optional so existing deps overrides
   * keep compiling; defaults to the real `Date.now`. Inject a fixed value
   * in tests for a deterministic `x-ratelimit-reset` wait computation.
   */
  now?: () => number;
}

const DEFAULT_DEPS: GithubProviderAdapterDeps = {
  ghText,
  ghApiJson,
  resolveViewerLogin: ghExecResolveViewerLogin,
  ghTextAsync,
  ghBytesUnbounded,
  sleepSync,
  now: Date.now,
};

/**
 * GitHub implementation of {@link ProviderPort}. `owner`/`repo` are resolved
 * once at construction (matching every migrated file's existing
 * `gh repo view` boilerplate) rather than re-resolved per call.
 */
export function createGithubProviderAdapter(
  owner: string,
  repo: string,
  deps: GithubProviderAdapterDeps = DEFAULT_DEPS,
): ProviderPort {
  const repoPath = `repos/${owner}/${repo}`;

  return {
    resolveRepositoryLocator(): ProviderRepositoryLocator {
      return { provider: 'github', owner, name: repo };
    },

    resolveViewerLogin(): string {
      return deps.resolveViewerLogin(GH_TEXT_LOOP_TIMEOUT_OPTIONS);
    },

    resolveViewerLoginSafe(): {
      viewerLogin: string;
      viewerLoginUnavailable: boolean;
    } {
      try {
        const raw = deps.ghText(
          ['api', 'user', '--jq', '.login'],
          GH_TEXT_LOOP_OPTIONS,
        );
        const normalized = raw.trim().toLowerCase();
        if (!normalized) {
          return { viewerLogin: '', viewerLoginUnavailable: true };
        }
        return { viewerLogin: normalized, viewerLoginUnavailable: false };
      } catch {
        return { viewerLogin: '', viewerLoginUnavailable: true };
      }
    },

    getWorkItem(number: number): ProviderWorkItem | null {
      let data: unknown;
      try {
        data = deps.ghApiJson(`${repoPath}/issues/${number}`);
      } catch (error) {
        if (deriveGhHttpStatus(error) === 404) {
          return null;
        }
        throw toProviderError(error);
      }
      const issue = data as RawIssue | null;
      if (!issue) {
        return null;
      }
      return {
        number: Number(issue.number ?? number),
        title: String(issue.title ?? ''),
        body: String(issue.body ?? ''),
        state: String(issue.state ?? '').toUpperCase(),
        labels: issue.labels,
        url: issue.url === undefined ? undefined : String(issue.url),
        htmlUrl:
          issue.html_url === undefined ? undefined : String(issue.html_url),
        milestone: issue.milestone,
        user: issue.user,
        authorAssociation:
          issue.author_association === undefined
            ? undefined
            : String(issue.author_association),
        createdAt:
          issue.created_at === undefined ? undefined : String(issue.created_at),
        updatedAt:
          issue.updated_at === undefined ? undefined : String(issue.updated_at),
      };
    },

    listOpenWorkItems(): ProviderWorkItem[] {
      const rows = deps.ghApiJson(`${repoPath}/issues?state=open`, {
        paginate: true,
      }) as (RawIssue & { pull_request?: unknown })[];
      return rows
        .filter((row) => row.pull_request == null)
        .map((row) => ({
          number: Number(row.number),
          title: String(row.title ?? ''),
          body: String(row.body ?? ''),
          // Raw REST casing (lowercase "open"/"closed"), NOT uppercased
          // like getWorkItem's state -- see provider-port.mts's doc
          // comment on this method for why the two differ.
          state: String(row.state ?? ''),
          labels: row.labels,
          url: row.url === undefined ? undefined : String(row.url),
          htmlUrl:
            row.html_url === undefined ? undefined : String(row.html_url),
          milestone: row.milestone,
          // #2767 (CodeRabbit review, PR #2840): populate user like
          // getWorkItem() above already does -- discover-orphan-filter.mts's
          // structural-evidence trustedEditor signal reads the author login
          // straight off the bulk listOpenWorkItems() result (no secondary
          // per-issue fetch), so an absent value here silently made the
          // author check fail closed for every live orphan candidate.
          user: row.user,
          // #2243 (Copilot review, PR #2557): populate createdAt like
          // getWorkItem() above already does -- discover-orphan-filter.mts's
          // triage-verdict staleness anchor reads this field straight off
          // the bulk listOpenWorkItems() result (no secondary per-issue
          // fetch), so an absent value here silently made that exclusion
          // never fire for a never-edited issue in real runs.
          createdAt:
            row.created_at === undefined ? undefined : String(row.created_at),
        }));
    },

    searchWorkItems(query: string): ProviderWorkItem[] {
      const result = deps.ghApiJson(
        `search/issues?q=${encodeURIComponent(query)}&per_page=100`,
      ) as { items?: RawIssue[] };
      return (result.items ?? []).map((item) => ({
        number: Number(item.number),
        title: String(item.title ?? ''),
        body: String(item.body ?? ''),
        // Raw REST casing (lowercase "open"/"closed"), NOT uppercased --
        // this method's own doc comment says "like listOpenWorkItems",
        // which deliberately preserves REST's raw casing (Copilot review,
        // #2400).
        state: String(item.state ?? ''),
        labels: item.labels,
        url: item.url === undefined ? undefined : String(item.url),
        htmlUrl:
          item.html_url === undefined ? undefined : String(item.html_url),
        milestone: item.milestone,
      }));
    },

    getWorkItemTimeline(number: number): ProviderTimelineEvent[] {
      return deps.ghApiJson(`${repoPath}/issues/${number}/timeline`, {
        paginate: true,
        extraArgs: ['-H', 'Accept: application/vnd.github+json'],
      }) as ProviderTimelineEvent[];
    },

    getWorkItemUserContentEdits(number: number): ProviderUserContentEdit[] {
      return fetchWorkItemUserContentEdits(deps, owner, repo, number);
    },

    getWorkItemUserContentEditTimestamps(number: number): string[] {
      // #2767 round 12 (Codex review, PR #2840): a single bounded page --
      // GraphQL's own `last:100`, no `before` cursor -- is enough for
      // every existing timestamp-only consumer (discover-readiness-check.mts,
      // discover-orphan-filter.mts, claim-approval-gate.mts, all via
      // resolveLatestSubstantiveIssueEditAt or an equivalent max-of-array
      // read): the true newest edit is always among the newest page,
      // regardless of total edit count, and none of them assume any
      // particular ordering. Delegating to fetchWorkItemUserContentEdits
      // (the full backward-paginated fetch #2767 added so the
      // trustedEditor signal sees EVERY editor, not just the most recent
      // 100) previously multiplied GraphQL cost by up to
      // USER_CONTENT_EDITS_MAX_PAGES for an issue with a large edit
      // history, and its 1,000-edit throw turned a freshness-only read
      // into a hard failure -- discover-orphan-filter.mts's own
      // freshness-anchor logic treats a thrown fetch as "anchor unknown"
      // and retains a candidate despite an actual, current trusted
      // rejection. getWorkItemUserContentEdits itself is unchanged: it
      // still needs the full paginated history.
      const page = fetchWorkItemUserContentEditsPage(
        deps,
        owner,
        repo,
        number,
        null,
      );
      return page.nodes
        .filter(
          (node): node is { editedAt: string } =>
            typeof node?.editedAt === 'string',
        )
        .map((node) => node.editedAt);
    },

    getWorkItemState(number: number): string | null {
      try {
        const state = deps.ghText(
          [
            'issue',
            'view',
            String(number),
            '--repo',
            `${owner}/${repo}`,
            '--json',
            'state',
            '--jq',
            '.state',
          ],
          GH_TEXT_LOOP_TIMEOUT_OPTIONS,
        );
        return state || null;
      } catch {
        return null;
      }
    },

    closeWorkItem(number: number, reason: string): void {
      deps.ghText(
        [
          'issue',
          'close',
          String(number),
          '--repo',
          `${owner}/${repo}`,
          '--reason',
          reason,
        ],
        GH_TEXT_LOOP_OPTIONS,
      );
    },

    // The two paginated GraphQL methods below build `gh api graphql` args
    // by hand and call `ghText(args, GH_TEXT_LOOP_OPTIONS)` directly rather
    // than routing through gh-exec.mts's shared `ghGraphql` helper, which
    // has no loop-options parameter. Both are called from a per-issue
    // pagination loop -- the exact tight-loop stdin hazard
    // `GH_TEXT_LOOP_OPTIONS` exists for (#1396) -- mirroring
    // `idd-roadmap-audit-execute.mts`'s pre-existing local `ghGraphql`
    // verbatim so this migration does not silently re-lose that bugfix.

    getWorkItemClosingPullRequestsPage(
      number: number,
      after: string | null,
    ): ProviderClosingPullRequestsPage {
      const query = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){
    issue(number:$number){
      closedByPullRequestsReferences(first:50,after:$after,includeClosedPrs:false){
        nodes { state number repository { nameWithOwner } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
      const apiArgs = [
        'api',
        'graphql',
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `repo=${repo}`,
        '-F',
        `number=${number}`,
      ];
      if (after) {
        apiArgs.push('-f', `after=${after}`);
      }
      const parsed = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS)) as {
        data?: {
          repository?: {
            issue?: {
              closedByPullRequestsReferences?: {
                nodes?: {
                  state?: unknown;
                  number?: unknown;
                  repository?: { nameWithOwner?: unknown } | null;
                }[];
                pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              };
            } | null;
          } | null;
        };
      };
      // #3871: the same response checks as getConnectedPullRequestEventsPage
      // (#3276). A GraphQL `errors` entry, a connection without `nodes` or
      // `pageInfo`, or a non-boolean `hasNextPage` is a failed read, not an
      // empty terminal page that would hide a PR the lookup never saw.
      assertNoGraphqlErrors(parsed, 'getWorkItemClosingPullRequestsPage');
      const connection =
        parsed.data?.repository?.issue?.closedByPullRequestsReferences;
      if (
        !connection ||
        !Array.isArray(connection.nodes) ||
        connection.pageInfo == null ||
        typeof connection.pageInfo !== 'object' ||
        typeof connection.pageInfo.hasNextPage !== 'boolean'
      ) {
        throw new Error(
          'closedByPullRequestsReferences: connection is null/absent or malformed (missing nodes/pageInfo/hasNextPage)',
        );
      }
      return {
        nodes: connection.nodes.map((node) => {
          // A node without a string state is malformed, and it must not reach
          // a reader that skips a non-OPEN node: that could read an open
          // closing reference as absent (fail closed, #3276).
          // GraphQL's PullRequestState has exactly these three values; any
          // other value is malformed data, not a state to skip.
          if (
            typeof node.state !== 'string' ||
            !['OPEN', 'CLOSED', 'MERGED'].includes(node.state)
          ) {
            throw new Error(
              'closedByPullRequestsReferences: node without a known PullRequest state',
            );
          }
          // An absent or non-integer number stays undefined: the reader
          // treats it as a failed lookup rather than guessing a PR.
          return {
            state: node.state,
            number:
              typeof node.number === 'number' && Number.isInteger(node.number)
                ? node.number
                : undefined,
            repository:
              typeof node.repository?.nameWithOwner === 'string'
                ? node.repository.nameWithOwner
                : undefined,
          };
        }),
        hasNextPage: connection.pageInfo.hasNextPage,
        // A non-string cursor becomes null, so a page that says it has more
        // without a usable cursor fails the pagination check in the reader.
        endCursor:
          typeof connection.pageInfo.endCursor === 'string'
            ? connection.pageInfo.endCursor
            : null,
      };
    },

    // See provider-port.mts's doc comment on this method: no caller uses it
    // today (#3276 moved resume-claim-routing.mts's sole call site to
    // getConnectedPullRequestEventsPage below, which throws on failure
    // instead of this method's fail-open empty-array swallow).
    getConnectedPullRequestEventsSingle(
      number: number,
    ): ProviderConnectedPrEvent[] {
      try {
        const parsed = JSON.parse(
          deps.ghText([
            'api',
            'graphql',
            '-f',
            `query=query($owner:String!,$repo:String!,$number:Int!){repository(owner:$owner,name:$repo){issue(number:$number){timelineItems(last:100,itemTypes:[CONNECTED_EVENT,DISCONNECTED_EVENT]){nodes{__typename ... on ConnectedEvent { subject { __typename ... on PullRequest { number state } } } ... on DisconnectedEvent { subject { __typename ... on PullRequest { number } } } }}}}}`,
            '-f',
            `owner=${owner}`,
            '-f',
            `repo=${repo}`,
            '-F',
            `number=${number}`,
          ]),
        ) as {
          data?: {
            repository?: { issue?: { timelineItems?: { nodes?: unknown } } };
          };
        };
        const nodes = parsed?.data?.repository?.issue?.timelineItems?.nodes;
        return Array.isArray(nodes)
          ? (nodes as ProviderConnectedPrEvent[])
          : [];
      } catch {
        return [];
      }
    },

    getConnectedPullRequestEventsPage(
      number: number,
      after: string | null,
    ): {
      events: ProviderConnectedPrEvent[];
      hasNextPage: boolean;
      endCursor: string | null;
    } {
      const query = `query($owner:String!,$repo:String!,$number:Int!,$after:String){
  repository(owner:$owner,name:$repo){
    issue(number:$number){
      timelineItems(first:50,after:$after,itemTypes:[CONNECTED_EVENT,DISCONNECTED_EVENT]){
        nodes {
          __typename
          ... on ConnectedEvent { subject { __typename ... on PullRequest { number state } } }
          ... on DisconnectedEvent { subject { __typename ... on PullRequest { number } } }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
      const apiArgs = [
        'api',
        'graphql',
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `repo=${repo}`,
        '-F',
        `number=${number}`,
      ];
      if (after) {
        apiArgs.push('-f', `after=${after}`);
      }
      const parsed = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS)) as {
        data?: {
          repository?: {
            issue?: {
              timelineItems?: {
                nodes?: unknown[];
                pageInfo?: { hasNextPage?: boolean; endCursor?: string | null };
              };
            } | null;
          } | null;
        };
      };
      // #3276 (Copilot review, PR #3386): a top-level GraphQL `errors` entry
      // can accompany a partial `data` object that still looks like a valid
      // (even if empty) timelineItems connection -- check errors first, the
      // same choke point every other GraphQL-backed method in this file
      // uses, so a failed lookup never falls through to the connection
      // validation below as though it had succeeded.
      assertNoGraphqlErrors(parsed, 'getConnectedPullRequestEventsPage');
      const connection = parsed.data?.repository?.issue?.timelineItems;
      // #3276 (Copilot review, PR #3386): a present `timelineItems`
      // connection with a missing/malformed `nodes` or `pageInfo` field is
      // malformed GraphQL data (a partial/truncated response), not a
      // legitimately empty terminal page -- validate explicitly instead of
      // defaulting each field independently to `[]`/`false`/`null`, which
      // would otherwise let fetchOpenLinkedPrReferences
      // (resume-claim-routing.mts) read a malformed page as
      // `lookupFailed: false` and still honor an issue-only forced handoff
      // the lookup never actually resolved. `hasNextPage` specifically must
      // be checked as a boolean, not merely that `pageInfo` exists -- a
      // `pageInfo: {}` shape would otherwise pass a bare truthiness check
      // and `hasNextPage ?? false` would silently read unknown pagination
      // state as terminal. Mirrors the established fail-closed pattern in
      // authoring-owner-provenance.mts's page validation.
      if (
        !connection ||
        !Array.isArray(connection.nodes) ||
        connection.pageInfo == null ||
        typeof connection.pageInfo !== 'object' ||
        typeof connection.pageInfo.hasNextPage !== 'boolean'
      ) {
        throw new Error(
          'timelineItems: connection is null/absent or malformed (missing nodes/pageInfo/hasNextPage)',
        );
      }
      return {
        events: connection.nodes as ProviderConnectedPrEvent[],
        hasNextPage: connection.pageInfo.hasNextPage,
        endCursor:
          typeof connection.pageInfo.endCursor === 'string'
            ? connection.pageInfo.endCursor
            : null,
      };
    },

    listIssueNumbersClosedByOpenChangeRequests(limit: number): number[] {
      // GraphQL, not `gh pr list --json closingIssuesReferences`: older GitHub
      // CLI releases reject that field (kurone-kito/idd-skill#4721).
      return listOpenChangeRequestClosingIssueNumbers(deps, owner, repo, limit);
    },

    listIssueBranchRefs(): string[] {
      const refs = deps.ghApiJson(
        `${repoPath}/git/matching-refs/heads/issue/`,
        {
          paginate: true,
        },
      ) as { ref?: unknown }[];
      return refs.map((entry) => String(entry.ref ?? ''));
    },

    listWorkItemComments(
      number: number,
      options?: { timeoutMs?: number; includeEditState?: boolean },
    ): ProviderComment[] {
      if (options?.includeEditState) {
        return collectWorkItemCommentsWithEditState(
          deps,
          owner,
          repo,
          number,
          options.timeoutMs,
        );
      }
      // `gh api --paginate` follows Link and stops without a speculative
      // empty page. Explicit per_page keeps a 300-comment log to three
      // REST pages instead of the API default of 30 (#3590).
      const rows = deps.ghApiJson(
        `${repoPath}/issues/${number}/comments?per_page=${WORK_ITEM_COMMENT_PAGE_SIZE}`,
        {
          paginate: true,
          ...(options?.timeoutMs !== undefined
            ? { timeout: options.timeoutMs }
            : {}),
        },
      ) as {
        id?: unknown;
        node_id?: unknown;
        body?: unknown;
        created_at?: unknown;
        updated_at?: unknown;
        user?: { login?: unknown };
      }[];
      return rows.map((row) => ({
        id: Number(row.id),
        nodeId: String(row.node_id ?? ''),
        body: String(row.body ?? ''),
        createdAt: String(row.created_at ?? ''),
        updatedAt: String(row.updated_at ?? row.created_at ?? ''),
        authorLogin: String(row.user?.login ?? ''),
      }));
    },

    postWorkItemComment(number: number, body: string): ProviderPostedComment {
      return postWorkItemCommentWithRetry(deps, repoPath, number, body);
    },

    getCollaboratorPermission(
      login: string,
    ): ProviderCollaboratorPermissionResult {
      const normalized = login.trim().toLowerCase();
      try {
        const raw = deps.ghText(
          [
            'api',
            `${repoPath}/collaborators/${encodeURIComponent(normalized)}/permission`,
          ],
          { stdio: ['ignore', 'pipe', 'ignore'] },
        );
        const parsed = JSON.parse(raw) as {
          permission?: unknown;
          role_name?: unknown;
        };
        return {
          outcome: 'found',
          permission: String(parsed?.permission ?? '')
            .trim()
            .toLowerCase(),
          roleName: String(parsed?.role_name ?? '')
            .trim()
            .toLowerCase(),
        };
      } catch (error) {
        const status = deriveGhHttpStatus(error);
        if (status === 404) {
          return { outcome: 'not-collaborator' };
        }
        return {
          outcome: 'error',
          error: {
            category: statusToCategory(status),
            message: `collaborator permission lookup failed: ${status ?? 'unknown'}`,
            cause: error,
          },
          httpStatus: status,
        };
      }
    },

    getChangeRequest(number: number): ProviderChangeRequestState | null {
      try {
        const raw = deps.ghText(
          [
            'pr',
            'view',
            String(number),
            '--repo',
            `${owner}/${repo}`,
            '--json',
            'mergeable,mergeStateStatus',
          ],
          GH_TEXT_LOOP_OPTIONS,
        );
        const parsed = JSON.parse(raw) as {
          mergeable?: unknown;
          mergeStateStatus?: unknown;
        };
        return {
          mergeable: String(parsed.mergeable ?? ''),
          mergeStateStatus: String(parsed.mergeStateStatus ?? ''),
        };
      } catch (error) {
        if (deriveGhHttpStatus(error) === 404) {
          return null;
        }
        throw error;
      }
    },

    getChangeRequestHeadSha(
      number: number,
      options?: { timeoutMs?: number },
    ): string {
      return deps.ghText(
        [
          'pr',
          'view',
          String(number),
          '-R',
          `${owner}/${repo}`,
          '--json',
          'headRefOid',
          '--jq',
          '.headRefOid',
        ],
        options?.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {},
      );
    },

    listRequiredChecksSummary(number: number): ProviderRequiredChecksSummary {
      const args = [
        'pr',
        'checks',
        String(number),
        '--repo',
        `${owner}/${repo}`,
        '--required',
        '--json',
        'name,state,completedAt',
      ];
      let raw: string;
      let noRequiredChecksConfigured = false;
      try {
        raw = deps.ghText(args, GH_TEXT_LOOP_OPTIONS);
      } catch (error) {
        const stderr = String(
          (error as { stderr?: unknown } | null)?.stderr ?? '',
        );
        if (/no required checks reported/i.test(stderr)) {
          raw = '[]';
          noRequiredChecksConfigured = true;
        } else {
          const stdout = String(
            (error as { stdout?: unknown } | null)?.stdout ?? '',
          ).trim();
          if (!stdout) {
            throw error;
          }
          raw = stdout;
        }
      }
      const rows = JSON.parse(raw || '[]') as {
        name?: unknown;
        state?: unknown;
        completedAt?: unknown;
      }[];
      return {
        checks: rows.map((row) => ({
          name: String(row.name ?? ''),
          state: String(row.state ?? ''),
          completedAt: row.completedAt ? String(row.completedAt) : null,
        })),
        noRequiredChecksConfigured,
      };
    },

    listRequiredChecks(number: number): ProviderRequiredCheck[] {
      return this.listRequiredChecksSummary(number).checks;
    },

    listReviews(number: number): unknown[] {
      return deps.ghApiJson(`${repoPath}/pulls/${number}/reviews`, {
        paginate: true,
      }) as unknown[];
    },

    // #3336: `gh pr list --limit 100` silently capped this at 100 rows, so
    // a repository with more than 100 open pull requests could miss an
    // issue's own open PR (findIssueRelatedOpenPrs in
    // resume-route-selection.mts filters this result by body reference).
    // Page through every open PR via the paginated REST endpoint instead,
    // matching listOpenWorkItems's own `issues?state=open` pagination
    // pattern above. `html_url` (not the REST API `url` field) is the web
    // URL `gh pr list --json url` returned before this change.
    // A row the API did not fill in cannot be told from a pull request that
    // does not close the issue, so a malformed raw row throws instead of being
    // coerced (issue 4372): callers that scan bodies for a closing keyword
    // would otherwise read a truncated row as "no reference". A pull request
    // with no description has a null `body`, which stays valid.
    listOpenChangeRequests(): ProviderChangeRequestSummary[] {
      const rows = deps.ghApiJson(`${repoPath}/pulls?state=open&per_page=100`, {
        paginate: true,
      });
      if (!Array.isArray(rows)) {
        throw new Error('open pull request list is not an array');
      }
      return rows.map((row: unknown) => {
        const raw = row as {
          number?: unknown;
          title?: unknown;
          body?: unknown;
          html_url?: unknown;
        } | null;
        if (
          raw === null ||
          typeof raw !== 'object' ||
          typeof raw.number !== 'number' ||
          !Number.isSafeInteger(raw.number) ||
          raw.number <= 0 ||
          typeof raw.title !== 'string' ||
          typeof raw.html_url !== 'string' ||
          (raw.body !== null && typeof raw.body !== 'string')
        ) {
          throw new Error('open pull request list holds a malformed row');
        }
        return {
          number: raw.number,
          title: raw.title,
          body: raw.body ?? '',
          url: raw.html_url,
        };
      });
    },

    listChangeRequestReviewThreads(
      number: number,
    ): { isResolved: boolean | null }[] {
      const query = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      reviewThreads(first:100,after:$cursor){
        nodes { isResolved }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
      const threads: { isResolved: boolean | null }[] = [];
      let cursor: string | null = null;
      while (true) {
        const apiArgs = [
          'api',
          'graphql',
          '-f',
          `query=${query}`,
          '-f',
          `owner=${owner}`,
          '-f',
          `repo=${repo}`,
          '-F',
          `number=${number}`,
        ];
        if (cursor) {
          apiArgs.push('-f', `cursor=${cursor}`);
        }
        const parsed = JSON.parse(
          deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS),
        ) as {
          data?: {
            repository?: {
              pullRequest?: {
                reviewThreads?: {
                  nodes?: { isResolved?: unknown }[];
                  pageInfo?: {
                    hasNextPage?: boolean;
                    endCursor?: string | null;
                  };
                } | null;
              } | null;
            } | null;
          };
        };
        const connection = parsed.data?.repository?.pullRequest?.reviewThreads;
        for (const node of connection?.nodes ?? []) {
          threads.push({
            isResolved: (node.isResolved ?? null) as boolean | null,
          });
        }
        const pageInfo = connection?.pageInfo;
        if (!pageInfo?.hasNextPage) {
          break;
        }
        if (!pageInfo.endCursor) {
          throw new Error(
            'review thread pagination payload is missing endCursor',
          );
        }
        cursor = pageInfo.endCursor;
      }
      return threads;
    },

    async getWorkItemForTraversalAsync(
      number: number,
    ): Promise<ProviderTraversalIssueLookup> {
      const args = [
        'api',
        `repos/${owner}/${repo}/issues/${number}`,
        '--jq',
        '.',
      ];
      try {
        // #1394: parse INSIDE the retry task, not after it resolves. A
        // truncated-but-successful gh exit (the field evidence's "unexpected
        // end of JSON input") surfaces as a JSON.parse failure on a resolved
        // string, not a thrown transport error -- parsing outside the task
        // would let that SyntaxError escape the retry loop and the
        // classifiers below, aborting the whole traversal on exactly the
        // transient hiccup the retry exists for.
        const parsed = await withBoundedRetry(
          async () => {
            let raw: string;
            try {
              raw = await deps.ghTextAsync(args, {
                maxBuffer: GH_ASYNC_MAX_BUFFER,
              });
            } catch (error) {
              raw = wrapTraversalGhFailure(error, args);
            }
            const trimmed = raw.trim();
            if (!trimmed || trimmed === 'null') {
              return null;
            }
            return JSON.parse(trimmed);
          },
          {
            isRetryable: (error) =>
              classifyInaccessibleIssueLookup(error) === null,
          },
        );
        if (parsed === null) {
          return { outcome: 'not-found' };
        }
        return { outcome: 'found', item: parsed };
      } catch (error) {
        const classification = classifyInaccessibleIssueLookup(error);
        if (classification === 'not-found') {
          return { outcome: 'not-found' };
        }
        if (classification === 'inaccessible') {
          return { outcome: 'inaccessible' };
        }
        throw error;
      }
    },

    async listWorkItemSubIssueNodesAsync(number: number): Promise<unknown[]> {
      const query = `query($owner:String!, $repo:String!, $number:Int!, $after:String) {
  repository(owner:$owner, name:$repo) {
    issue(number:$number) {
      subIssues(first:100, after:$after) {
        nodes {
          number
        }
        pageInfo {
          hasNextPage
          endCursor
        }
      }
    }
  }
}`;
      const nodes: unknown[] = [];
      let after = '';
      for (;;) {
        const variables: Record<string, string | number> = {
          owner,
          repo,
          number,
        };
        if (after) {
          variables.after = after;
        }
        const result = (await withBoundedRetry(async () => {
          const apiArgs = ['api', 'graphql', '-f', `query=${query}`];
          for (const [name, value] of Object.entries(variables)) {
            if (value === '' || value === null || value === undefined) {
              continue;
            }
            const flag = typeof value === 'number' ? '-F' : '-f';
            apiArgs.push(flag, `${name}=${value}`);
          }
          try {
            const stdout = await deps.ghTextAsync(apiArgs, {
              maxBuffer: GH_ASYNC_MAX_BUFFER,
            });
            const parsed = JSON.parse(stdout.trim() || '{}') as {
              errors?: unknown;
            };
            if (Array.isArray(parsed.errors) && parsed.errors.length > 0) {
              // A GraphQL throttle can arrive as a successful response whose
              // `errors` say so; keep the text as stderr-style evidence (the
              // catch below carries it onto the rebuilt error, #3598).
              throw preserveTransportEvidence(
                new Error(formatTraversalGraphqlErrors(parsed.errors)),
                graphqlErrorEvidence(parsed.errors),
              );
            }
            return parsed;
          } catch (error) {
            if (isNotDispatchedRefusal(error)) throw error;
            const stderr = String(
              (error as { stderr?: unknown } | null)?.stderr ?? '',
            ).trim();
            const detail = stderr || (error as Error).message;
            throw preserveTransportEvidence(
              new Error(`gh api graphql failed: ${detail}`),
              error,
            );
          }
        })) as {
          data?: {
            repository?: {
              issue?: {
                subIssues?: {
                  nodes?: unknown;
                  pageInfo?: { hasNextPage?: unknown; endCursor?: unknown };
                };
              };
            };
          };
        };
        const connection = result?.data?.repository?.issue?.subIssues;
        if (
          !connection ||
          !Array.isArray(connection.nodes) ||
          !connection.pageInfo
        ) {
          throw new Error(`subIssues connection missing for issue #${number}`);
        }
        nodes.push(...connection.nodes);
        if (!connection.pageInfo.hasNextPage) {
          break;
        }
        if (!connection.pageInfo.endCursor) {
          throw new Error(
            `subIssues pagination cursor missing for issue #${number}`,
          );
        }
        after = String(connection.pageInfo.endCursor);
      }
      return nodes;
    },

    async listWorkItemCommentsWithRetryAsync(
      number: number,
      options?: { includeEditState?: boolean },
    ): Promise<unknown[]> {
      if (options?.includeEditState) {
        const comments = await collectWorkItemCommentsWithEditStateRetrying(
          deps,
          owner,
          repo,
          number,
        );
        return comments.map(toRawRestComment);
      }
      const comments: unknown[] = [];
      for (let page = 1; ; page += 1) {
        const pageResult = await withBoundedRetry(
          async () => readRestCommentPage(deps, owner, repo, number, page),
          { isRetryable: isRetryableWorkItemCommentError },
        );
        comments.push(...pageResult.rows);
        // Link is the end signal, including a full page with no
        // rel="next" and a page whose Link header is absent. Do not
        // fetch another page just because this one was full (#3590).
        if (!pageResult.hasNextPage) {
          break;
        }
      }
      return comments;
    },

    searchOpenWorkItems(query: {
      label?: string;
      matchBody?: string;
      fields: string[];
      limit: number;
      strict?: boolean;
    }): unknown[] {
      const args = [
        'search',
        'issues',
        '--repo',
        `${owner}/${repo}`,
        '--state',
        'open',
        '--limit',
        String(query.limit),
        '--json',
        query.fields.join(','),
      ];
      if (query.label) {
        args.push('--label', query.label);
      }
      if (query.matchBody) {
        args.push('--match', 'body', query.matchBody);
      }
      const raw = deps
        .ghText(
          args,
          query.strict
            ? { ...GH_TEXT_LOOP_OPTIONS, maxBuffer: STRICT_SEARCH_MAX_BUFFER }
            : GH_TEXT_LOOP_OPTIONS,
        )
        .trim();
      if (query.strict) {
        // #3624: a strict caller must not read a failed search as zero hits.
        // `gh search issues --json` prints `[]` for a genuinely empty result,
        // so empty output, `null`, or any non-array value is a failure shape.
        if (!raw || raw === 'null') {
          throw new Error('gh search issues returned no JSON array');
        }
        const strictParsed: unknown = JSON.parse(raw);
        if (!Array.isArray(strictParsed)) {
          throw new Error('gh search issues returned a non-array response');
        }
        return strictParsed;
      }
      const parsed = raw && raw !== 'null' ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed : [];
    },

    // --- #2267 additions below. -------------------------------------------

    getRepositoryDefaultBranch(
      defaultBranchOwner: string,
      defaultBranchRepo: string,
    ): string | null {
      return readGithubRepoDefaultBranch(defaultBranchOwner, defaultBranchRepo);
    },

    resolveViewerAppSlugSafe(): { appSlug: string; unavailable: boolean } {
      const raw = safeGhTextLocal(
        deps,
        ['api', 'app', '--jq', '.slug // .app_slug // empty'],
        GH_TEXT_LOOP_OPTIONS,
      ).trim();
      return raw
        ? { appSlug: raw, unavailable: false }
        : { appSlug: '', unavailable: true };
    },

    resolveViewerLoginSafeQuiet(): {
      viewerLogin: string;
      viewerLoginUnavailable: boolean;
    } {
      // #2267: mirrors resolveViewerLoginSafe's query/never-throw contract,
      // but with advisory-convergence.mts's own env-conditional stdio (CI
      // stays silent/piped; a local run's stderr stays visible to the
      // operator watching it) -- see this method's doc comment in
      // provider-port.mts for why it is not folded into the existing one.
      const stdio: GhTextOptions['stdio'] = process.env.GITHUB_ACTIONS
        ? ['ignore', 'pipe', 'pipe']
        : ['ignore', 'pipe', 'inherit'];
      try {
        const raw = deps.ghText(['api', 'user', '--jq', '.login'], { stdio });
        const normalized = raw.trim().toLowerCase();
        if (!normalized) {
          return { viewerLogin: '', viewerLoginUnavailable: true };
        }
        return { viewerLogin: normalized, viewerLoginUnavailable: false };
      } catch {
        return { viewerLogin: '', viewerLoginUnavailable: true };
      }
    },

    getRepositoryContentAtRef(
      contentOwner: string,
      contentRepo: string,
      path: string,
      ref: string,
    ): unknown | null {
      try {
        // The contents response wraps base64 content in a JSON envelope, so a
        // file near the API limit can exceed Node's 1 MiB default buffer and
        // fail with ENOBUFS. Only this read gets the larger buffer. The loop
        // stdio options matter too: without them, `gh`'s stderr passes to
        // this process, so every expected 404 for a missing file would print
        // `gh: Not Found (HTTP 404)` (reproduced on PR #5203).
        const raw = deps.ghText(
          [
            'api',
            `repos/${contentOwner}/${contentRepo}/contents/${path}?ref=${encodeURIComponent(ref)}`,
          ],
          { ...GH_TEXT_LOOP_OPTIONS, maxBuffer: CONTENTS_READ_MAX_BUFFER },
        );
        return JSON.parse(raw) as unknown;
      } catch (error) {
        if (deriveGhHttpStatus(error) === 404) {
          return null;
        }
        throw error;
      }
    },

    getRepositoryFileContentAtRef(
      repoRef: string,
      path: string,
      ref: string,
    ): ProviderGovernanceReadOutcome<string> {
      try {
        // Encode each segment so a PR-controlled name such as `a?b#c` stays
        // in the contents path instead of starting a query or fragment.
        const encodedPath = path
          .split('/')
          .map((segment) => encodeURIComponent(segment))
          .join('/');
        const content = deps.ghText([
          'api',
          `repos/${repoRef}/contents/${encodedPath}`,
          '--method',
          'GET',
          '--field',
          `ref=${ref}`,
          '--jq',
          '.content',
        ]);
        return { outcome: 'ok', value: content };
      } catch (error) {
        if (deriveGhHttpStatus(error) === 404) {
          return { outcome: 'not-found' };
        }
        throw error;
      }
    },

    getRepositoryFileBytesAtRef(
      owner: string,
      repo: string,
      path: string,
      ref: string,
    ): RepositoryFileBytesOutcome {
      // The entry's own type, size, and sha come from the parent directory
      // listing, not from a request for the path itself. A path request
      // follows a symlink and returns the target's metadata, and it does not
      // serve files above 100 MB as JSON. A directory listing names each
      // entry's type without following it.
      const segments = path.split('/');
      const name = segments[segments.length - 1] ?? '';
      const parentSegments = segments.slice(0, -1);
      const encodeSegments = (parts: string[]): string =>
        parts.map((segment) => encodeURIComponent(segment)).join('/');
      const parentEndpoint =
        parentSegments.length === 0
          ? `repos/${owner}/${repo}/contents?ref=${encodeURIComponent(ref)}`
          : `repos/${owner}/${repo}/contents/${encodeSegments(parentSegments)}?ref=${encodeURIComponent(ref)}`;
      const endpoint = `repos/${owner}/${repo}/contents/${encodeSegments(segments)}?ref=${encodeURIComponent(ref)}`;
      // True only for a 404 from the path request. Any answer that is not a
      // 404, including a failed request, is inconclusive (#5342).
      const pathRequestIsNotFound = (requestEndpoint: string): boolean => {
        try {
          deps.ghText(['api', requestEndpoint], {
            ...GH_TEXT_LOOP_OPTIONS,
            maxBuffer: CONTENTS_READ_MAX_BUFFER,
          });
          return false;
        } catch (error) {
          return deriveGhHttpStatus(error) === 404;
        }
      };
      let listingText: string;
      try {
        listingText = deps.ghText(['api', parentEndpoint], {
          ...GH_TEXT_LOOP_OPTIONS,
          maxBuffer: CONTENTS_READ_MAX_BUFFER,
        });
      } catch (error) {
        if (deriveGhHttpStatus(error) === 404) {
          return { outcome: 'not-found' };
        }
        throw error;
      }
      const listing = JSON.parse(listingText) as unknown;
      if (!Array.isArray(listing)) {
        // A parent that is a regular file has no children, so a path beneath
        // it is absent. This is the file-to-directory change case (#5342).
        if (
          typeof listing === 'object' &&
          listing !== null &&
          (listing as { type?: unknown }).type === 'file'
        ) {
          return { outcome: 'not-found' };
        }
        throw new Error(`directory listing for ${path} is not an array`);
      }
      const match = listing.find(
        (item): item is Record<string, unknown> =>
          typeof item === 'object' &&
          item !== null &&
          (item as { name?: unknown }).name === name,
      );
      if (match === undefined) {
        // The contents API returns at most 1000 entries for a directory, so a
        // listing that long may have dropped the entry. A path request answers
        // for the name itself, so its 404 proves the file is absent. Any other
        // answer leaves the absence inconclusive, and that fails closed. A
        // listed entry carries its own type, size, and sha, so it is usable at
        // any length (#5342).
        if (listing.length >= 1000) {
          if (pathRequestIsNotFound(endpoint)) {
            return { outcome: 'not-found' };
          }
          throw new Error(
            `directory listing for ${path} may be truncated at 1000 entries`,
          );
        }
        return { outcome: 'not-found' };
      }
      const entry = match as {
        type?: unknown;
        size?: unknown;
        sha?: unknown;
        submodule_git_url?: unknown;
      };
      // GitHub can list a submodule as a file for backward compatibility, and
      // names it with submodule_git_url. Such an entry is not a file.
      if (
        entry.type !== 'file' ||
        typeof entry.submodule_git_url === 'string'
      ) {
        return { outcome: 'not-a-file' };
      }
      if (typeof entry.size !== 'number' || !Number.isFinite(entry.size)) {
        throw new Error(`file entry for ${path} has no numeric size`);
      }
      if (typeof entry.sha !== 'string') {
        throw new Error(`file entry for ${path} has no string sha`);
      }
      if (entry.size > RAW_FILE_BYTES_LIMIT) {
        return { outcome: 'too-large' };
      }
      // The raw request is sent only after the entry and size checks pass. A
      // failure names the unencoded path, since the bare gh error names only
      // the encoded endpoint, and keeps the original error as its cause.
      let bytes: Buffer;
      try {
        bytes = deps.ghBytesUnbounded([
          'api',
          endpoint,
          '-H',
          'Accept: application/vnd.github.raw',
        ]);
      } catch (error) {
        throw new Error(`raw read of ${path} failed`, { cause: error });
      }
      // The git blob hash is SHA-1 over `blob <byte length>`, a NUL byte, and
      // the content. The listing sha must match it, or the bytes are not the
      // stored file. This relies on the contents API reporting the blob hash
      // as `sha`, which this repository does not verify against the live API.
      const blobHash = createHash('sha1')
        .update(Buffer.from(`blob ${bytes.length}\0`, 'utf8'))
        .update(bytes)
        .digest('hex');
      if (blobHash !== entry.sha) {
        throw new Error(
          `raw contents of ${path} do not match the listing blob sha`,
        );
      }
      return { outcome: 'ok', bytes };
    },

    getTeamMembershipStateSafe(
      org: string,
      teamSlug: string,
      login: string,
    ): string {
      return safeGhTextLocal(
        deps,
        [
          'api',
          `orgs/${org}/teams/${teamSlug}/memberships/${encodeURIComponent(login)}`,
          '--jq',
          '.state',
        ],
        GH_TEXT_LOOP_OPTIONS,
      ).trim();
    },

    getChangeRequestHeadShaAndAuthor(
      number: number,
    ): ProviderChangeRequestHeadShaAndAuthor {
      const raw = deps.ghText([
        'pr',
        'view',
        String(number),
        '-R',
        `${owner}/${repo}`,
        '--json',
        'headRefOid,author,baseRefName',
      ]);
      const parsed = JSON.parse(raw) as {
        headRefOid?: unknown;
        author?: { login?: unknown } | null;
        baseRefName?: unknown;
      };
      return {
        headSha: String(parsed.headRefOid ?? ''),
        authorLogin: String(parsed.author?.login ?? ''),
        baseRefName: String(parsed.baseRefName ?? ''),
      };
    },

    getChangeRequestConvergenceView(
      number: number,
    ): ProviderChangeRequestConvergenceView {
      const raw = deps.ghText([
        'pr',
        'view',
        String(number),
        '-R',
        `${owner}/${repo}`,
        '--json',
        'headRefOid,headRefName,author,url',
      ]);
      const parsed = JSON.parse(raw) as {
        headRefOid?: unknown;
        headRefName?: unknown;
        author?: { login?: unknown } | null;
        url?: unknown;
      };
      const headSha = String(parsed.headRefOid ?? '');
      return {
        headSha,
        // A non-string head name is unreadable, not a name: pass it through as
        // empty so the claimless check refuses it, instead of coercing it into
        // a valid-looking branch name (kurone-kito/idd-skill#4735, Copilot review).
        headRefName:
          typeof parsed.headRefName === 'string' ? parsed.headRefName : '',
        authorLogin: String(parsed.author?.login ?? ''),
        url: String(parsed.url ?? ''),
        closingIssuesReferences: fetchChangeRequestClosingIssueReferences(
          deps,
          owner,
          repo,
          number,
          headSha,
        ),
      };
    },

    getChangeRequestReadinessSnapshot(
      number: number,
    ): ProviderChangeRequestReadinessSnapshot {
      const raw = deps.ghText([
        'pr',
        'view',
        String(number),
        '-R',
        `${owner}/${repo}`,
        '--json',
        'headRefOid,baseRefName,url,author,reviewDecision,statusCheckRollup,mergeable,mergeStateStatus,body',
      ]);
      const parsed = JSON.parse(raw) as {
        headRefOid?: unknown;
        baseRefName?: unknown;
        url?: unknown;
        author?: { login?: unknown } | null;
        reviewDecision?: unknown;
        statusCheckRollup?: unknown;
        mergeable?: unknown;
        mergeStateStatus?: unknown;
        body?: unknown;
      };
      const headSha = String(parsed.headRefOid ?? '');
      return {
        headSha,
        baseRefName: String(parsed.baseRefName ?? ''),
        url: String(parsed.url ?? ''),
        authorLogin: String(parsed.author?.login ?? ''),
        reviewDecision:
          parsed.reviewDecision == null ? null : String(parsed.reviewDecision),
        statusCheckRollup: parsed.statusCheckRollup,
        mergeable: String(parsed.mergeable ?? ''),
        mergeStateStatus: String(parsed.mergeStateStatus ?? ''),
        closingIssuesReferences: fetchChangeRequestClosingIssueReferences(
          deps,
          owner,
          repo,
          number,
          headSha,
        ),
        body: String(parsed.body ?? ''),
      };
    },

    getChangeRequestBranchAndChecks(
      number: number,
    ): ProviderChangeRequestBranchAndChecks {
      return fetchChangeRequestBranchAndChecks(deps, owner, repo, number);
    },

    getChangeRequestHeadRef(number: number): string {
      return deps.ghText([
        'api',
        `${repoPath}/pulls/${number}`,
        '--jq',
        '.head.ref',
      ]);
    },

    listMergedChangeRequests(
      limit: number,
      sinceDate: string | null,
    ): ProviderMergedChangeRequestSummary[] {
      const args = [
        'pr',
        'list',
        '-R',
        `${owner}/${repo}`,
        '--state',
        'merged',
        '--limit',
        String(limit),
        '--json',
        'number,mergedAt',
      ];
      if (sinceDate) {
        args.push('--search', `merged:>=${sinceDate}`);
      }
      const raw = deps.ghText(args, GH_TEXT_LOOP_OPTIONS);
      const rows = JSON.parse(raw || '[]') as {
        number?: unknown;
        mergedAt?: unknown;
      }[];
      return rows.map((row) => ({
        number: Number(row.number),
        mergedAt: String(row.mergedAt ?? ''),
      }));
    },

    getMergedChangeRequestMeta(
      number: number,
    ): ProviderMergedChangeRequestMeta | null {
      const query = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){ number merged mergedAt headRefOid mergeCommit{oid} }
  }
}`;
      const apiArgs = [
        'api',
        'graphql',
        ...graphqlHostnameArgs(),
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `repo=${repo}`,
        '-F',
        `number=${number}`,
      ];
      const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
      assertNoGraphqlErrors(raw, 'getMergedChangeRequestMeta');
      const parsed = raw as {
        data?: {
          repository?: {
            pullRequest?: {
              number?: unknown;
              merged?: unknown;
              mergedAt?: unknown;
              headRefOid?: unknown;
              mergeCommit?: { oid?: unknown } | null;
            } | null;
          } | null;
        };
      };
      const pr = parsed.data?.repository?.pullRequest;
      if (pr?.merged !== true) {
        return null;
      }
      return {
        number: Number(pr.number ?? number),
        merged: true,
        mergedAt: pr.mergedAt == null ? null : String(pr.mergedAt),
        headRefOid: pr.headRefOid == null ? null : String(pr.headRefOid),
        mergeCommitOid:
          pr.mergeCommit?.oid == null ? null : String(pr.mergeCommit.oid),
      };
    },

    getMergedChangeRequestMetaBatch(
      numbers: readonly number[],
    ): Map<number, ProviderMergedChangeRequestMeta | null> {
      const distinct = [...new Set(numbers)];
      for (const number of distinct) {
        if (!Number.isSafeInteger(number) || number <= 0) {
          throw new Error(
            `getMergedChangeRequestMetaBatch: ${String(number)} is not a positive integer pull request number`,
          );
        }
      }
      if (distinct.length > MERGED_CHANGE_REQUEST_META_BATCH_LIMIT) {
        throw new Error(
          `getMergedChangeRequestMetaBatch: ${distinct.length} pull requests exceed the limit of ${MERGED_CHANGE_REQUEST_META_BATCH_LIMIT} per call`,
        );
      }
      const answers = new Map<number, ProviderMergedChangeRequestMeta | null>();
      if (distinct.length === 0) {
        return answers;
      }
      // The same fields the single read selects, one aliased field per pull
      // request. The numbers are checked positive integers above, so they
      // are safe to write into the query text.
      const selections = distinct
        .map(
          (number) =>
            `pr${number}: pullRequest(number:${number}){ number merged mergedAt headRefOid mergeCommit{oid} }`,
        )
        .join('\n    ');
      const query = `query($owner:String!,$repo:String!){
  repository(owner:$owner,name:$repo){
    ${selections}
  }
}`;
      const apiArgs = [
        'api',
        'graphql',
        ...graphqlHostnameArgs(),
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `repo=${repo}`,
      ];
      const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
      // All-or-nothing: any error, missing answer or mismatched number makes
      // the whole batch throw, so the caller falls back to the single reads
      // and keeps their failure meaning.
      assertNoGraphqlErrors(raw, 'getMergedChangeRequestMetaBatch');
      const repository = (
        raw as { data?: { repository?: Record<string, unknown> | null } }
      ).data?.repository;
      if (repository == null || typeof repository !== 'object') {
        throw new Error(
          'getMergedChangeRequestMetaBatch: the response has no repository',
        );
      }
      // A nullable metadata field is null or a string. An absent key is also
      // malformed, because the query selects every field, so the batch throws
      // rather than reading it as missing.
      const isStringOrNull = (value: unknown): boolean =>
        value === null || typeof value === 'string';
      for (const number of distinct) {
        const pr = repository[`pr${number}`] as {
          number?: unknown;
          merged?: unknown;
          mergedAt?: unknown;
          headRefOid?: unknown;
          mergeCommit?: { oid?: unknown } | null;
        } | null;
        if (pr == null || typeof pr !== 'object') {
          throw new Error(
            `getMergedChangeRequestMetaBatch: the response has no answer for pull request #${number}`,
          );
        }
        if (typeof pr.number !== 'number') {
          throw new Error(
            `getMergedChangeRequestMetaBatch: the answer for pull request #${number} has no numeric number field`,
          );
        }
        if (pr.number !== number) {
          throw new Error(
            `getMergedChangeRequestMetaBatch: the answer for pull request #${number} names #${String(pr.number)}`,
          );
        }
        if (typeof pr.merged !== 'boolean') {
          throw new Error(
            `getMergedChangeRequestMetaBatch: the answer for pull request #${number} has no boolean merged field`,
          );
        }
        // Every answer's metadata is checked, merged or not, so a malformed
        // answer never reaches the map. A merge commit is null, or an object
        // whose oid is a string or null; a primitive or an array has no oid,
        // so it fails the same check.
        const { mergeCommit } = pr;
        const mergeCommitValid =
          mergeCommit === null || isStringOrNull(mergeCommit?.oid);
        if (
          !isStringOrNull(pr.mergedAt) ||
          !isStringOrNull(pr.headRefOid) ||
          !mergeCommitValid
        ) {
          throw new Error(
            `getMergedChangeRequestMetaBatch: the answer for pull request #${number} has a malformed metadata field`,
          );
        }
        if (pr.merged !== true) {
          answers.set(number, null);
          continue;
        }
        answers.set(number, {
          number,
          merged: true,
          mergedAt: pr.mergedAt === null ? null : String(pr.mergedAt),
          headRefOid: pr.headRefOid === null ? null : String(pr.headRefOid),
          mergeCommitOid:
            mergeCommit == null || mergeCommit.oid === null
              ? null
              : String(mergeCommit.oid),
        });
      }
      return answers;
    },

    listChangeRequestChecks(number: number): ProviderRequiredCheck[] {
      // #2267: matches review-activity-snapshot.mts's pre-migration
      // `ghJson(..., { allowStatuses: [1, 8] })` exactly -- an exit-code
      // allowlist requiring stdout to actually look like JSON, not a
      // stderr-content match. `gh pr checks` (no `--required`) exits 1 or 8
      // while checks are pending/failing or reporting a mixed state, a
      // routine outcome for this ALL-checks call -- but an allowed exit
      // status with genuinely empty/non-JSON stdout (a different failure
      // wearing the same exit code) still rethrows, unlike
      // {@link listRequiredChecks}'s stricter `--required` recovery, which
      // matches on stderr content instead.
      const args = [
        'pr',
        'checks',
        String(number),
        '--repo',
        `${owner}/${repo}`,
        '--json',
        'name,state,completedAt',
      ];
      let raw: string;
      try {
        raw = deps.ghText(args, GH_TEXT_LOOP_OPTIONS);
      } catch (error) {
        const status = Number(
          (error as { status?: unknown } | null)?.status ?? -1,
        );
        const stdout = String(
          (error as { stdout?: unknown } | null)?.stdout ?? '',
        );
        if (![1, 8].includes(status) || !/^\s*[[{]/.test(stdout)) {
          const stderr = String(
            (error as { stderr?: unknown } | null)?.stderr ?? '',
          );
          if (status === 1 && /no checks reported/i.test(stderr)) {
            raw = '[]';
          } else {
            throw error;
          }
        } else {
          raw = stdout;
        }
      }
      const rows = JSON.parse(raw || '[]') as {
        name?: unknown;
        state?: unknown;
        completedAt?: unknown;
      }[];
      return rows.map((row) => ({
        name: String(row.name ?? ''),
        state: String(row.state ?? ''),
        completedAt: row.completedAt ? String(row.completedAt) : null,
      }));
    },

    getChangeRequestRequestedReviewerLogins(number: number): string[] {
      const result = deps.ghApiJson(
        `${repoPath}/pulls/${number}/requested_reviewers`,
      ) as { users?: { login?: unknown }[] };
      return (result.users ?? []).map((user) => String(user.login ?? ''));
    },

    getChangeRequestRequestedReviewerLoginsGraphql(
      number: number,
    ): string[] | null {
      try {
        const query = `query($owner:String!,$repo:String!,$number:Int!){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      reviewRequests(first:100){
        nodes { requestedReviewer { ...on Bot{login} ...on User{login} ...on Mannequin{login} } }
      }
    }
  }
}`;
        const apiArgs = [
          'api',
          'graphql',
          ...graphqlHostnameArgs(),
          '-f',
          `query=${query}`,
          '-f',
          `owner=${owner}`,
          '-f',
          `repo=${repo}`,
          '-F',
          `number=${number}`,
        ];
        const parsed = JSON.parse(
          deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS),
        ) as {
          data?: {
            repository?: {
              pullRequest?: {
                reviewRequests?: {
                  nodes?: { requestedReviewer?: { login?: unknown } | null }[];
                } | null;
              } | null;
            } | null;
          };
        };
        const nodes =
          parsed.data?.repository?.pullRequest?.reviewRequests?.nodes ?? [];
        return nodes
          .map((node) => node.requestedReviewer?.login)
          .filter((login): login is string => typeof login === 'string');
      } catch {
        return null;
      }
    },

    listChangeRequestChangedFiles(number: number): string[] {
      const rows = deps.ghApiJson(`${repoPath}/pulls/${number}/files`, {
        paginate: true,
      }) as { filename?: unknown }[];
      // kurone-kito/idd-skill#2657 (Codex review, PR #2895, round 12):
      // current path only -- never a renamed-away `.previous_filename`.
      // This general-purpose list also backs CODEOWNERS resolution and
      // required-reviewer pattern matching (pre-merge-readiness.mts),
      // where a stale rename source could pull in an obsolete owner or
      // let an approval from it substitute for the destination path's
      // real owner. The self-referential-bootstrap check and scope-overrun
      // audit use the separate renamed-from list; current-path consumers
      // above must not use it.
      return rows.map((row) => String(row.filename ?? ''));
    },

    listChangeRequestRenamedFromPaths(number: number): string[] {
      const rows = deps.ghApiJson(`${repoPath}/pulls/${number}/files`, {
        paginate: true,
      }) as { filename?: unknown; previous_filename?: unknown }[];
      // kurone-kito/idd-skill#2657 (Codex review, PR #2895): a renamed
      // file's OLD path, deliberately kept out of the general-purpose
      // `listChangeRequestChangedFiles` above (see its own doc comment).
      // A consumer matching changed files against a committed allowlist
      // of paths (the self-referential-bootstrap-auto trigger-file check)
      // must recognize a renamed file by its OLD path too, or a
      // rename-shaped checker repair away from an allowlisted path
      // recreates the exact self-referential deadlock that mechanism
      // exists to solve.
      return rows.flatMap((row) => {
        const filename = String(row.filename ?? '');
        const previousFilename =
          typeof row.previous_filename === 'string'
            ? row.previous_filename
            : '';
        return previousFilename && previousFilename !== filename
          ? [previousFilename]
          : [];
      });
    },

    listChangeRequestCommits(number: number): unknown[] {
      return deps.ghApiJson(`${repoPath}/pulls/${number}/commits`, {
        paginate: true,
      }) as unknown[];
    },

    listChangeRequestReviewThreadsWithComments(
      number: number,
    ): ProviderReviewThreadWithComments[] {
      const nodes = fetchReviewThreadsGeneric(
        deps,
        owner,
        repo,
        number,
        // #3269: `id` added -- the comment's own GraphQL node id, needed to
        // batch-fetch getReviewThreadCommentUserContentEdits for exactly
        // the qualifying advisory-bot comments (see that method's doc
        // comment on provider-port.mts).
        'id body createdAt updatedAt lastEditedAt author { login } pullRequestReview { id }',
      );
      return nodes.map((node) => ({
        id: node.id,
        isResolved: node.isResolved,
        resolvedByLogin: node.resolvedByLogin,
        comments: node.comments.map((comment) => ({
          id: comment.id == null ? undefined : String(comment.id),
          body: String(comment.body ?? ''),
          createdAt: String(comment.createdAt ?? ''),
          updatedAt: String(comment.updatedAt ?? ''),
          authorLogin: String(comment.author?.login ?? ''),
          pullRequestReviewId:
            comment.pullRequestReview?.id == null
              ? null
              : String(comment.pullRequestReview.id),
          lastEditedAt: mapLastEditedAt(comment.lastEditedAt),
        })),
      }));
    },

    listChangeRequestReviewThreadsExtended(
      number: number,
    ): ProviderReviewThreadExtended[] {
      const nodes = fetchReviewThreadsGeneric(
        deps,
        owner,
        repo,
        number,
        'body url createdAt updatedAt lastEditedAt author { login }',
      );
      return nodes.map((node) => ({
        isResolved: node.isResolved,
        path: node.path,
        comments: node.comments.map((comment) => ({
          body: String(comment.body ?? ''),
          url: comment.url == null ? undefined : String(comment.url),
          createdAt: String(comment.createdAt ?? ''),
          updatedAt: String(comment.updatedAt ?? ''),
          authorLogin: String(comment.author?.login ?? ''),
          lastEditedAt: mapLastEditedAt(comment.lastEditedAt),
        })),
      }));
    },

    listChangeRequestReviewThreadCommentIds(
      number: number,
    ): ProviderReviewThreadCommentIds[] {
      const nodes = fetchReviewThreadsGeneric(
        deps,
        owner,
        repo,
        number,
        'databaseId',
      );
      return nodes.map((node) => ({
        threadId: node.id,
        isResolved: node.isResolved,
        commentDatabaseIds: node.comments
          .map((comment) => comment.databaseId)
          .filter((id): id is number => typeof id === 'number'),
      }));
    },

    getReviewThreadCommentUserContentEdits(
      nodeIds: string[],
    ): ProviderReviewThreadCommentEditHistory[] {
      return fetchReviewThreadCommentUserContentEdits(deps.ghText, nodeIds);
    },

    listChangeRequestGraphqlComments(number: number): ProviderGraphqlComment[] {
      const query = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      comments(first:100,after:$cursor){
        nodes { body url createdAt updatedAt lastEditedAt author { login } }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
      const out: ProviderGraphqlComment[] = [];
      let cursor: string | null = null;
      while (true) {
        const apiArgs = [
          'api',
          'graphql',
          ...graphqlHostnameArgs(),
          '-f',
          `query=${query}`,
          '-f',
          `owner=${owner}`,
          '-f',
          `repo=${repo}`,
          '-F',
          `number=${number}`,
        ];
        if (cursor) {
          apiArgs.push('-f', `cursor=${cursor}`);
        }
        const rawComments = JSON.parse(
          deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS),
        );
        assertNoGraphqlErrors(rawComments, 'listChangeRequestGraphqlComments');
        const parsed = rawComments as {
          data?: {
            repository?: {
              pullRequest?: {
                comments?: {
                  nodes?: {
                    body?: unknown;
                    url?: unknown;
                    createdAt?: unknown;
                    updatedAt?: unknown;
                    lastEditedAt?: unknown;
                    author?: { login?: unknown } | null;
                  }[];
                  pageInfo?: {
                    hasNextPage?: boolean;
                    endCursor?: string | null;
                  };
                } | null;
              } | null;
            } | null;
          };
        };
        // Fail fast on a missing pullRequest node or connection, matching
        // merged-pr-feedback-sweep.mts's pre-migration fetchAllNodes
        // (Codex review, PR #2429): an absent node/connection is otherwise
        // read as zero comments, making a PR look "clean" -- the silent
        // false negative this check exists to prevent.
        const pullRequest = parsed.data?.repository?.pullRequest;
        if (pullRequest == null) {
          throw new Error(
            `listChangeRequestGraphqlComments: PR #${number} returned no pullRequest node`,
          );
        }
        const connection = pullRequest.comments;
        if (connection == null) {
          throw new Error(
            `listChangeRequestGraphqlComments: PR #${number} returned a null comments connection`,
          );
        }
        for (const node of connection.nodes ?? []) {
          out.push({
            body: String(node.body ?? ''),
            url: String(node.url ?? ''),
            createdAt: String(node.createdAt ?? ''),
            updatedAt: String(node.updatedAt ?? ''),
            authorLogin: String(node.author?.login ?? ''),
            lastEditedAt: mapLastEditedAt(node.lastEditedAt),
          });
        }
        const pageInfo = connection.pageInfo;
        if (!pageInfo?.hasNextPage) {
          break;
        }
        if (!pageInfo.endCursor) {
          throw new Error(
            `listChangeRequestGraphqlComments: page reported hasNextPage without endCursor for PR #${number}`,
          );
        }
        cursor = pageInfo.endCursor;
      }
      return out;
    },

    listChangeRequestGraphqlReviews(number: number): ProviderGraphqlReview[] {
      const query = `query($owner:String!,$repo:String!,$number:Int!,$cursor:String){
  repository(owner:$owner,name:$repo){
    pullRequest(number:$number){
      reviews(first:100,after:$cursor){
        nodes {
          body
          url
          state
          submittedAt
          author { login }
          commit { oid }
          comments(first:100) {
            totalCount
            nodes { replyTo { id } }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;
      const out: ProviderGraphqlReview[] = [];
      let cursor: string | null = null;
      while (true) {
        const apiArgs = [
          'api',
          'graphql',
          ...graphqlHostnameArgs(),
          '-f',
          `query=${query}`,
          '-f',
          `owner=${owner}`,
          '-f',
          `repo=${repo}`,
          '-F',
          `number=${number}`,
        ];
        if (cursor) {
          apiArgs.push('-f', `cursor=${cursor}`);
        }
        const rawReviews = JSON.parse(
          deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS),
        );
        assertNoGraphqlErrors(rawReviews, 'listChangeRequestGraphqlReviews');
        const parsed = rawReviews as {
          data?: {
            repository?: {
              pullRequest?: {
                reviews?: {
                  nodes?: {
                    body?: unknown;
                    url?: unknown;
                    state?: unknown;
                    submittedAt?: unknown;
                    author?: { login?: unknown } | null;
                    commit?: { oid?: unknown } | null;
                    comments?: {
                      totalCount?: unknown;
                      nodes?:
                        | ({ replyTo?: { id?: unknown } | null } | null)[]
                        | null;
                    } | null;
                  }[];
                  pageInfo?: {
                    hasNextPage?: boolean;
                    endCursor?: string | null;
                  };
                } | null;
              } | null;
            } | null;
          };
        };
        // Fail fast on a missing pullRequest node or connection, matching
        // merged-pr-feedback-sweep.mts's pre-migration fetchAllNodes
        // (Codex review, PR #2429) -- see listChangeRequestGraphqlComments's
        // identical check above for the full rationale.
        const pullRequest = parsed.data?.repository?.pullRequest;
        if (pullRequest == null) {
          throw new Error(
            `listChangeRequestGraphqlReviews: PR #${number} returned no pullRequest node`,
          );
        }
        const connection = pullRequest.reviews;
        if (connection == null) {
          throw new Error(
            `listChangeRequestGraphqlReviews: PR #${number} returned a null reviews connection`,
          );
        }
        if (!Array.isArray(connection.nodes)) {
          throw new Error(
            `listChangeRequestGraphqlReviews: reviews connection is malformed (missing nodes) for PR #${number}`,
          );
        }
        for (const node of connection.nodes) {
          const commentCount =
            typeof node.comments?.totalCount === 'number'
              ? node.comments.totalCount
              : null;
          const commentNodes = node.comments?.nodes ?? null;
          const commentsComplete =
            commentCount !== null &&
            commentCount >= 0 &&
            commentNodes !== null &&
            commentCount <= commentNodes.length;
          const replyOnly =
            commentsComplete &&
            commentNodes.length > 0 &&
            commentNodes.every((comment) => comment?.replyTo?.id != null);
          out.push({
            body: String(node.body ?? ''),
            url: String(node.url ?? ''),
            state: String(node.state ?? ''),
            submittedAt:
              node.submittedAt == null ? null : String(node.submittedAt),
            authorLogin: String(node.author?.login ?? ''),
            commitOid:
              node.commit?.oid == null ? null : String(node.commit.oid),
            commentCount: commentsComplete ? commentCount : null,
            replyOnly,
          });
        }
        const pageInfo = connection.pageInfo;
        if (
          pageInfo == null ||
          typeof pageInfo !== 'object' ||
          typeof pageInfo.hasNextPage !== 'boolean'
        ) {
          throw new Error(
            `listChangeRequestGraphqlReviews: page is malformed (missing pageInfo/hasNextPage) for PR #${number}`,
          );
        }
        if (!pageInfo.hasNextPage) {
          break;
        }
        if (!pageInfo.endCursor) {
          throw new Error(
            `listChangeRequestGraphqlReviews: page reported hasNextPage without endCursor for PR #${number}`,
          );
        }
        cursor = pageInfo.endCursor;
      }
      return out;
    },

    listBranchRules(
      rulesOwner: string,
      rulesRepo: string,
      ref: string,
    ): ProviderGovernanceReadOutcome<unknown[]> {
      return fetchGovernanceOutcome(
        () =>
          deps.ghApiJson(
            `repos/${rulesOwner}/${rulesRepo}/rules/branches/${encodeURIComponent(ref)}`,
            { paginate: true },
          ) as unknown[],
      );
    },

    getBranchProtection(
      protectionOwner: string,
      protectionRepo: string,
      ref: string,
    ): ProviderGovernanceReadOutcome<unknown> {
      return fetchGovernanceOutcome(() =>
        deps.ghApiJson(
          `repos/${protectionOwner}/${protectionRepo}/branches/${encodeURIComponent(ref)}/protection`,
        ),
      );
    },

    getRepositoryRulesetDetail(
      path: string,
    ): ProviderGovernanceReadOutcome<unknown> {
      return fetchGovernanceOutcome(() =>
        deps.ghApiJson(path, {
          extraArgs: ['-H', 'Accept: application/vnd.github+json'],
        }),
      );
    },

    getWorkflowRun(
      runOwner: string,
      runRepo: string,
      runId: string | number,
    ): unknown {
      const raw = deps.ghText(
        ['api', `repos/${runOwner}/${runRepo}/actions/runs/${runId}`],
        GH_TEXT_LOOP_TIMEOUT_OPTIONS,
      );
      return JSON.parse(raw.trim() || '{}');
    },

    // kurone-kito/idd-skill#2926 (round 2 -- Copilot + Codex review, PR
    // #2930): delegates to the module-level {@link fetchCheckRunWorkflowPaths}
    // (full-walk pagination + same-suite ownership defense), matching the
    // `fetchWorkItemUserContentEdits`-style split this file already uses
    // for its other bounded-pagination method above rather than inlining
    // the loop into the returned adapter object.
    listCheckRunWorkflowPaths(
      pathsOwner: string,
      pathsRepo: string,
      headSha: string,
      checkName: string,
    ): ProviderCheckRunWorkflowPath[] {
      return fetchCheckRunWorkflowPaths(
        deps,
        pathsOwner,
        pathsRepo,
        headSha,
        checkName,
      );
    },

    getWorkflowRunJobs(
      jobsOwner: string,
      jobsRepo: string,
      runId: string | number,
    ): unknown {
      // Not `--paginate`: bounded to a handful of jobs per run (this
      // workflow declares two), well under the API's own per-page cap, and
      // `--paginate` without `--jq` would emit one JSON object per page
      // rather than a single parseable document.
      const raw = deps.ghText(
        ['api', `repos/${jobsOwner}/${jobsRepo}/actions/runs/${runId}/jobs`],
        GH_TEXT_LOOP_TIMEOUT_OPTIONS,
      );
      return JSON.parse(raw.trim() || '{}');
    },

    listWorkflowRunArtifacts(
      artifactsOwner: string,
      artifactsRepo: string,
      runId: string | number,
    ): unknown {
      // Not `--paginate`, same rationale as getWorkflowRunJobs above: a
      // run legitimately uploads at most a handful of artifacts, well
      // under the API's own per-page cap.
      const raw = deps.ghText(
        [
          'api',
          `repos/${artifactsOwner}/${artifactsRepo}/actions/runs/${runId}/artifacts`,
        ],
        GH_TEXT_LOOP_TIMEOUT_OPTIONS,
      );
      return JSON.parse(raw.trim() || '{}');
    },

    listWorkflowRuns(
      runsOwner: string,
      runsRepo: string,
      workflowName: string,
      limit: number,
    ): {
      id: string;
      conclusion: string | null;
      status: string;
      createdAt: string;
    }[] {
      const raw = deps.ghText(
        [
          'run',
          'list',
          '--repo',
          `${runsOwner}/${runsRepo}`,
          '--workflow',
          workflowName,
          '--limit',
          String(limit),
          '--json',
          'databaseId,conclusion,status,createdAt',
        ],
        GH_TEXT_LOOP_OPTIONS,
      );
      const rows = JSON.parse(raw || '[]') as {
        databaseId?: unknown;
        conclusion?: unknown;
        status?: unknown;
        createdAt?: unknown;
      }[];
      return rows.map((row) => ({
        // String(...), not Number(...): preserves a databaseId above
        // Number.MAX_SAFE_INTEGER exactly (Codex review, PR #2429).
        id: String(row.databaseId ?? ''),
        conclusion: row.conclusion == null ? null : String(row.conclusion),
        status: String(row.status ?? ''),
        createdAt: String(row.createdAt ?? ''),
      }));
    },

    getChangeRequestHeadShaAtRepo(
      atRepoOwner: string,
      atRepoRepo: string,
      number: number,
    ): string {
      return deps.ghText([
        'pr',
        'view',
        String(number),
        '-R',
        `${atRepoOwner}/${atRepoRepo}`,
        '--json',
        'headRefOid',
        '--jq',
        '.headRefOid',
      ]);
    },

    getChangeRequestHeadRefNameAtRepo(
      atRepoOwner: string,
      atRepoRepo: string,
      number: number,
    ): string {
      return deps.ghText([
        'pr',
        'view',
        String(number),
        '-R',
        `${atRepoOwner}/${atRepoRepo}`,
        '--json',
        'headRefName',
        '--jq',
        '.headRefName',
      ]);
    },

    getChangeRequestAtRepo(
      atRepoOwner: string,
      atRepoRepo: string,
      number: number,
    ): ProviderChangeRequestState | null {
      try {
        const raw = deps.ghText(
          [
            'pr',
            'view',
            String(number),
            '-R',
            `${atRepoOwner}/${atRepoRepo}`,
            '--json',
            'mergeable,mergeStateStatus',
          ],
          GH_TEXT_LOOP_OPTIONS,
        );
        const parsed = JSON.parse(raw) as {
          mergeable?: unknown;
          mergeStateStatus?: unknown;
        };
        return {
          mergeable: String(parsed.mergeable ?? ''),
          mergeStateStatus: String(parsed.mergeStateStatus ?? ''),
        };
      } catch (error) {
        if (deriveGhHttpStatus(error) === 404) {
          return null;
        }
        throw error;
      }
    },

    getChangeRequestOutcomeAtRepo(
      atRepoOwner: string,
      atRepoRepo: string,
      number: number,
    ): ProviderChangeRequestOutcome | null {
      try {
        const raw = deps.ghText(
          [
            'pr',
            'view',
            String(number),
            '-R',
            `${atRepoOwner}/${atRepoRepo}`,
            '--json',
            'state,mergedAt,headRefOid',
          ],
          GH_TEXT_LOOP_OPTIONS,
        );
        const parsed = JSON.parse(raw) as {
          state?: unknown;
          mergedAt?: unknown;
          headRefOid?: unknown;
        };
        const mergedAt = String(parsed.mergedAt ?? '');
        return {
          state: String(parsed.state ?? '').toUpperCase(),
          // A never-merged pull request reads back as null (or, defensively,
          // as Go's zero time), never as a merge timestamp.
          mergedAt:
            mergedAt === '' || mergedAt.startsWith('0001-01-01')
              ? null
              : mergedAt,
          headRefOid: String(parsed.headRefOid ?? ''),
        };
      } catch (error) {
        if (deriveGhHttpStatus(error) === 404) {
          return null;
        }
        throw error;
      }
    },

    mergeChangeRequestAtRepo(
      mergeOwner: string,
      mergeRepo: string,
      number: number,
      headSha: string,
    ): string {
      return deps.ghText([
        'pr',
        'merge',
        String(number),
        '-R',
        `${mergeOwner}/${mergeRepo}`,
        '--merge',
        '--match-head-commit',
        headSha,
      ]);
    },

    mergeChangeRequestAdminAtRepo(
      mergeOwner: string,
      mergeRepo: string,
      number: number,
      headSha: string,
    ): string {
      return deps.ghText([
        'pr',
        'merge',
        String(number),
        '-R',
        `${mergeOwner}/${mergeRepo}`,
        '--merge',
        '--match-head-commit',
        headSha,
        '--admin',
      ]);
    },

    getChangeRequestAuthor(number: number): ProviderChangeRequestAuthor | null {
      const query = `
        query($owner: String!, $repo: String!, $number: Int!) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              author { login __typename }
            }
          }
        }`;
      const apiArgs = [
        'api',
        'graphql',
        ...graphqlHostnameArgs(),
        '-f',
        `query=${query}`,
        '-f',
        `owner=${owner}`,
        '-f',
        `repo=${repo}`,
        '-F',
        `number=${number}`,
      ];
      const rawAuthor = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
      assertNoGraphqlErrors(rawAuthor, 'getChangeRequestAuthor');
      const parsed = rawAuthor as {
        data?: {
          repository?: {
            pullRequest?: {
              author?: { login?: unknown; __typename?: unknown } | null;
            } | null;
          } | null;
        } | null;
      };
      const author = parsed.data?.repository?.pullRequest?.author;
      if (!author) {
        return null;
      }
      return {
        login: String(author.login ?? ''),
        typename: author.__typename == null ? null : String(author.__typename),
      };
    },

    listChangeRequestReviewThreadsWithAuthorType(
      number: number,
    ): ProviderReviewThreadWithAuthorType[] {
      const nodes = fetchReviewThreadsGeneric(
        deps,
        owner,
        repo,
        number,
        // #3269: `id` added -- see the identical addition and doc comment
        // on `listChangeRequestReviewThreadsWithComments` above.
        'id body createdAt updatedAt lastEditedAt author { login __typename } pullRequestReview { id }',
      );
      return nodes.map((node) => ({
        id: node.id,
        isResolved: node.isResolved,
        resolvedByLogin: node.resolvedByLogin,
        comments: node.comments.map((comment) => ({
          id: comment.id == null ? undefined : String(comment.id),
          body: String(comment.body ?? ''),
          createdAt: String(comment.createdAt ?? ''),
          updatedAt: String(comment.updatedAt ?? ''),
          authorLogin: String(comment.author?.login ?? ''),
          authorTypename:
            comment.author?.__typename == null
              ? null
              : String(comment.author.__typename),
          pullRequestReviewId:
            comment.pullRequestReview?.id == null
              ? null
              : String(comment.pullRequestReview.id),
          lastEditedAt: mapLastEditedAt(comment.lastEditedAt),
        })),
      }));
    },

    getChangeRequestReviewsWithHeadCommitDate(
      number: number,
    ): ProviderReviewsWithHeadCommitDate {
      const query = `
        query($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
          repository(owner: $owner, name: $repo) {
            pullRequest(number: $number) {
              reviews(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes {
                  id
                  commit { oid }
                  submittedAt
                  state
                  author { login __typename }
                  comments(first: 100) {
                    totalCount
                    nodes { replyTo { id } }
                  }
                  body
                }
              }
              commits(last: 1) {
                nodes { commit { committedDate } }
              }
            }
          }
        }`;
      const nodes: {
        id?: unknown;
        commit?: { oid?: unknown } | null;
        submittedAt?: unknown;
        state?: unknown;
        author?: { login?: unknown; __typename?: unknown } | null;
        comments?: {
          totalCount?: unknown;
          nodes?: ({ replyTo?: { id?: unknown } | null } | null)[] | null;
        } | null;
        body?: unknown;
      }[] = [];
      let headCommittedAt = '';
      let cursor: string | null = null;
      while (true) {
        const apiArgs = [
          'api',
          'graphql',
          ...graphqlHostnameArgs(),
          '-f',
          `query=${query}`,
          '-f',
          `owner=${owner}`,
          '-f',
          `repo=${repo}`,
          '-F',
          `number=${number}`,
        ];
        if (cursor) {
          apiArgs.push('-f', `cursor=${cursor}`);
        }
        const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
        assertNoGraphqlErrors(raw, 'getChangeRequestReviewsWithHeadCommitDate');
        const parsed = raw as {
          data?: {
            repository?: {
              pullRequest?: {
                reviews?: {
                  pageInfo?: {
                    hasNextPage?: boolean;
                    endCursor?: string | null;
                  };
                  nodes?: typeof nodes;
                } | null;
                commits?: {
                  nodes?: { commit?: { committedDate?: unknown } | null }[];
                } | null;
              } | null;
            } | null;
          };
        };
        const pullRequest = parsed.data?.repository?.pullRequest;
        nodes.push(...(pullRequest?.reviews?.nodes ?? []));
        if (!headCommittedAt) {
          headCommittedAt = String(
            pullRequest?.commits?.nodes?.[0]?.commit?.committedDate ?? '',
          );
        }
        const pageInfo = pullRequest?.reviews?.pageInfo;
        if (!pageInfo?.hasNextPage) {
          break;
        }
        if (!pageInfo.endCursor) {
          throw new Error(
            `getChangeRequestReviewsWithHeadCommitDate: review page reported hasNextPage without endCursor for PR #${number}`,
          );
        }
        cursor = pageInfo.endCursor;
      }
      return {
        reviews: nodes.map((node) => {
          const totalCount =
            typeof node.comments?.totalCount === 'number'
              ? node.comments.totalCount
              : null;
          const commentNodes = node.comments?.nodes ?? [];
          // #3262: fail closed toward NOT reply-only -- a truncated
          // connection (more comments exist than the first 100 fetched),
          // zero comments, or any comment lacking `replyTo` all mean this
          // is not (provably) a reply-only review.
          const truncated =
            totalCount == null || totalCount > commentNodes.length;
          const replyOnly =
            !truncated &&
            commentNodes.length > 0 &&
            commentNodes.every((comment) => comment?.replyTo?.id != null);
          return {
            id: String(node.id ?? ''),
            authorLogin: String(node.author?.login ?? ''),
            authorTypename:
              node.author?.__typename == null
                ? null
                : String(node.author.__typename),
            submittedAt:
              node.submittedAt == null ? null : String(node.submittedAt),
            commitId: node.commit?.oid == null ? null : String(node.commit.oid),
            commentCount: totalCount,
            body: node.body == null ? null : String(node.body),
            replyOnly,
            state: node.state == null ? null : String(node.state),
          };
        }),
        headCommittedAt,
      };
    },

    getChangeRequestHeadObservedAt(number: number): string {
      return fetchChangeRequestHeadObservedAt(deps, owner, repo, number);
    },

    mergeChangeRequest(number: number, headSha: string): string {
      return deps.ghText([
        'pr',
        'merge',
        String(number),
        '-R',
        `${owner}/${repo}`,
        '--merge',
        '--match-head-commit',
        headSha,
      ]);
    },

    mergeChangeRequestAdmin(number: number, headSha: string): string {
      return deps.ghText([
        'pr',
        'merge',
        String(number),
        '-R',
        `${owner}/${repo}`,
        '--merge',
        '--match-head-commit',
        headSha,
        '--admin',
      ]);
    },

    postReviewCommentReply(
      number: number,
      commentId: number,
      body: string,
    ): { id: number } {
      const out = deps.ghText(
        [
          'api',
          '--method',
          'POST',
          `${repoPath}/pulls/${number}/comments/${commentId}/replies`,
          '--input',
          '-',
        ],
        { input: JSON.stringify({ body }) },
      );
      const parsed = JSON.parse(out) as { id: number };
      return { id: parsed.id };
    },

    resolveChangeRequestReviewThread(threadId: string): void {
      const mutation = `mutation($threadId:ID!){
  resolveReviewThread(input:{threadId:$threadId}){ thread { isResolved } }
}`;
      const apiArgs = [
        'api',
        'graphql',
        ...graphqlHostnameArgs(),
        '-f',
        `query=${mutation}`,
        '-f',
        `threadId=${threadId}`,
      ];
      const raw = JSON.parse(deps.ghText(apiArgs, GH_TEXT_LOOP_OPTIONS));
      assertNoGraphqlErrors(raw, 'resolveReviewThread');
      const parsed = raw as {
        data?: { resolveReviewThread?: { thread?: { isResolved?: unknown } } };
      };
      if (parsed.data?.resolveReviewThread?.thread?.isResolved !== true) {
        throw new Error(
          `resolveChangeRequestReviewThread: GitHub did not confirm thread ${threadId} as resolved`,
        );
      }
    },

    listCapabilityDeclarations(): ProviderCapabilityDeclaration[] {
      return PROVIDER_CAPABILITY_GROUPS.map((group) => ({
        group,
        requirement: group === 'advisory-review' ? 'optional' : 'required',
        supported: true,
      }));
    },
  };
}

/** Coerce a GraphQL response's `errors[]` array into one readable string;
 * backs {@link createGithubProviderAdapter}'s `listWorkItemSubIssueNodesAsync`. */
function formatTraversalGraphqlErrors(errors: unknown[]): string {
  return errors
    .map((error) =>
      String(
        (error as { message?: unknown } | null)?.message ??
          'unknown GraphQL error',
      ),
    )
    .join('; ');
}

/** One `owner/name` value. The owner is a GitHub login (letters, digits and
 * hyphens), or an Enterprise Managed User login, which also has an underscore.
 * The repository name is letters, digits, `.`, `_` and `-`, and is never `.`
 * or `..`, so both halves are safe to put in a REST path unencoded. */
const GITHUB_REPOSITORY_VALUE =
  /^([A-Za-z0-9_-]+)\/(?!\.{1,2}$)([A-Za-z0-9._-]+)$/;

/** The host and `owner/repo` a git remote URL names, or `null`. Accepts only URL
 * forms (`https`, `http`, `ssh`, `git`, `git+ssh`, or scp-like `[user@]host:path`):
 * a filesystem path or `file:` URL names no repository identity here. The host
 * is lowercased and includes a port when the URL has one. */
export function repositoryFromRemoteUrl(
  remote: string,
): { host: string; owner: string; repo: string } | null {
  const text = remote.trim();
  let host: string;
  let path: string;
  if (text.includes('://')) {
    let url: URL;
    try {
      url = new URL(text);
    } catch {
      return null;
    }
    const schemes = ['https:', 'http:', 'ssh:', 'git:', 'git+ssh:'];
    if (!schemes.includes(url.protocol)) return null;
    // A port equal to the scheme's default names the same host as no port
    // (URL() already drops the https and http defaults, not ssh or git).
    const defaultPorts: Record<string, string> = {
      'https:': '443',
      'http:': '80',
      'ssh:': '22',
      'git:': '9418',
      'git+ssh:': '22',
    };
    host = url.port === defaultPorts[url.protocol] ? url.hostname : url.host;
    // The raw path text, not `url.pathname`: URL() resolves dot segments, so
    // `o/x/../r` would otherwise read as `o/r`. The host above is normalized
    // on purpose (case and default port).
    // The authority ends at the first `/`, `?`, or `#`; a slash inside a query
    // or fragment is not the start of the path, so the path keeps its `?` or
    // `#` and the check below rejects it.
    const afterScheme = text.slice(text.indexOf('://') + 3);
    const authorityEnd = afterScheme.search(/[/?#]/u);
    path = authorityEnd === -1 ? '' : afterScheme.slice(authorityEnd);
  } else {
    const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(.+)$/.exec(text);
    if (!scp) return null;
    host = scp[1] ?? '';
    path = scp[2] ?? '';
  }
  // Exactly `owner/repo`, with at most one leading and one trailing slash and no
  // empty segment between: `outer/inner/repo` names a different repository than
  // its last two segments would suggest, and `o//r` is not a repository path.
  // A query, a fragment, or a percent-encoded byte (such as `%2F`, which would
  // hide a slash) is not a plain path. A dot segment is rejected below.
  if (/[?#%]/u.test(path)) return null;
  const parts = path.replace(/^\//u, '').replace(/\/$/u, '').split('/');
  if (
    parts.length !== 2 ||
    parts.some((part) => part === '' || part === '.' || part === '..')
  ) {
    return null;
  }
  const owner = parts[0] ?? '';
  const repo = (parts[1] ?? '').replace(/\.git$/u, '');
  return host && owner && repo
    ? { host: host.toLowerCase(), owner, repo }
    : null;
}

/** The host `gh` and the API calls after it target: `GH_HOST` when it is set (an
 * explicit host takes precedence, as in `gh`), else the Actions server
 * (`GITHUB_SERVER_URL`, `https://github.com` when unset). `null` when that host
 * cannot be parsed. */
export function activeGithubHost(): string | null {
  try {
    const explicit = process.env.GH_HOST?.trim();
    if (explicit) return new URL(`https://${explicit}`).host.toLowerCase();
    return new URL(
      process.env.GITHUB_SERVER_URL?.trim() || 'https://github.com',
    ).host.toLowerCase();
  } catch {
    return null;
  }
}

/** The environment for a `git` child: every variable except those whose name
 * starts with `GIT_` in any case. Windows environment names are
 * case-insensitive, so `git_dir` reaches git just as `GIT_DIR` does. */
export function gitChildEnvironment(
  source: NodeJS.ProcessEnv = process.env,
): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(source).filter(
      ([name]) => !name.toUpperCase().startsWith('GIT_'),
    ),
  );
}

/** True when the checkout's `origin` remote names `owner/repo` on the active
 * GitHub host (`activeGithubHost`), compared case-insensitively. An unreadable
 * origin, a missing remote, a remote that is not a repository URL, or an
 * unparseable host is false: the caller then uses `gh` (fail closed). */
export function originNamesRepository(owner: string, repo: string): boolean {
  const serverHost = activeGithubHost();
  if (serverHost === null) return false;
  let remote: string;
  try {
    remote = execFileSync('git', ['remote', 'get-url', 'origin'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      // An inherited GIT_DIR, GIT_WORK_TREE, or GIT_CONFIG_* would point this
      // read at another repository, so the git subprocess gets no GIT_* names.
      env: gitChildEnvironment(),
    });
  } catch {
    return false;
  }
  if (!isPlainRemoteUrl(remote.replace(/\n$/, ''))) return false;
  const origin = repositoryFromRemoteUrl(remote);
  if (origin !== null && origin.host !== serverHost.toLowerCase()) return false;
  return (
    origin !== null &&
    origin.owner.toLowerCase() === owner.toLowerCase() &&
    origin.repo.toLowerCase() === repo.toLowerCase()
  );
}

/** Resolve the current repository's owner/name, the shared resolver every
 * migrated helper reaches through the adapter instead of spelling the lookup
 * itself (#3715).
 *
 * #4110: the shortcut applies only inside GitHub Actions (`GITHUB_ACTIONS` is
 * `true`), and only when the checkout's `origin` remote names the same
 * owner/repo as a valid `GITHUB_REPOSITORY` (case-insensitively). Actions sets
 * the variable in every job, and an uncaught `gh repo view` timeout failed the
 * advisory job on setup.ubuntu#204 (observed 2026-10-08). The origin check
 * keeps a checkout of another repository resolving to its own remote. In every
 * other case, including an unreadable origin, the `gh repo view` lookup runs.
 * A local run therefore keeps that lookup even when a shell exports the
 * variable, so the write helpers (`post-idd-marker` and others) cannot follow
 * an exported value into another repository. A non-empty `GH_REPO` also keeps
 * the lookup, because an operator who sets it on purpose must not be
 * overridden; an empty `GH_REPO` counts as unset. */
export function resolveCurrentGithubRepository(): {
  owner: string;
  repo: string;
} {
  const match = GITHUB_REPOSITORY_VALUE.exec(
    process.env.GITHUB_REPOSITORY ?? '',
  );
  if (
    process.env.GITHUB_ACTIONS === 'true' &&
    !process.env.GH_REPO &&
    match &&
    originNamesRepository(match[1] ?? '', match[2] ?? '')
  ) {
    return { owner: match[1] ?? '', repo: match[2] ?? '' };
  }
  return resolveGhOwnerRepo({}, GH_TEXT_LOOP_OPTIONS);
}

/**
 * Whether `url` is printable ASCII with no space and no backslash. A URL parser
 * can drop or reinterpret whitespace, control characters, and a backslash, and
 * it can ignore a format character such as U+200B inside a host, so a URL with
 * any of them is refused before it is parsed.
 */
export function isPlainRemoteUrl(url: string): boolean {
  return /^[\x21-\x5b\x5d-\x7e]+$/.test(url);
}
