import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
} from '../src/scripts/advisory-wait-policy.mts';
import { renderExternalCheckWaiverComment } from '../src/scripts/marker-helpers.mts';
import {
  collectPreMergeReadiness,
  normalizeClaimComment,
  normalizeComment,
  normalizeReview,
  normalizeThread,
} from '../src/scripts/pre-merge-readiness.mts';
import { resolveCodeownersForFiles } from '../src/scripts/protocol-helpers.mts';
import { createFakeProviderAdapter } from '../src/scripts/provider-adapter-fake.mts';
import { createGithubProviderAdapter } from '../src/scripts/provider-adapter-github.mts';
import { stubExecutable } from './test-utils.mts';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

// ---------------------------------------------------------------------------
// Normalizer field-mapping unit tests (#1708 item 2).
//
// Each normalizer maps a raw REST/GraphQL payload's snake_case/nested field
// names onto the flat camelCase `*Like` shape `buildPreMergeReadinessSummary`
// (protocol-helpers.mts) expects. Previously unreferenced by any test.
// ---------------------------------------------------------------------------

test('normalizeComment maps REST issue-comment fields, falling back to createdAt when updated_at is absent', () => {
  assert.deepEqual(
    normalizeComment({
      id: 123,
      body: 'looks good',
      created_at: '2026-07-31T11:00:00Z',
      user: { login: 'Commenter-User' },
    }),
    {
      id: '123',
      author: { login: 'Commenter-User' },
      body: 'looks good',
      createdAt: '2026-07-31T11:00:00Z',
      updatedAt: '2026-07-31T11:00:00Z',
      lastEditedAt: undefined,
    },
  );
  assert.equal(
    normalizeComment({
      created_at: '2026-07-31T11:00:00Z',
      updated_at: '2026-07-31T12:00:00Z',
    }).updatedAt,
    '2026-07-31T12:00:00Z',
  );
});

test('normalizeComment carries last_edited_at through to lastEditedAt (#3246)', () => {
  assert.equal(
    normalizeComment({
      id: 123,
      body: 'looks good',
      created_at: '2026-07-31T11:00:00Z',
      user: { login: 'Commenter-User' },
      last_edited_at: null,
    }).lastEditedAt,
    null,
  );
  assert.equal(
    normalizeComment({
      id: 123,
      body: 'looks good',
      created_at: '2026-07-31T11:00:00Z',
      user: { login: 'Commenter-User' },
      last_edited_at: '2026-07-31T11:30:00Z',
    }).lastEditedAt,
    '2026-07-31T11:30:00Z',
  );
});

test('normalizeClaimComment maps only body/createdAt/author.login, dropping id/updatedAt', () => {
  assert.deepEqual(
    normalizeClaimComment({
      id: 999,
      body: '<!-- claimed-by: agent -->',
      created_at: '2026-07-30T10:00:00Z',
      updated_at: '2026-07-30T11:00:00Z',
      user: { login: 'claimant-user' },
    }),
    {
      body: '<!-- claimed-by: agent -->',
      createdAt: '2026-07-30T10:00:00Z',
      author: { login: 'claimant-user' },
      lastEditedAt: undefined,
    },
  );
});

test('normalizeReview maps REST review fields, deriving createdAt from submitted_at and falling back updatedAt to it', () => {
  assert.deepEqual(
    normalizeReview({
      state: 'APPROVED',
      user: { login: 'reviewer-user' },
      submitted_at: '2026-07-31T12:00:00Z',
      commit_id: 'abc123',
    }),
    {
      author: { login: 'reviewer-user', type: null },
      state: 'APPROVED',
      commitId: 'abc123',
      submittedAt: '2026-07-31T12:00:00Z',
      createdAt: '2026-07-31T12:00:00Z',
      updatedAt: '2026-07-31T12:00:00Z',
      // #3015: forwarded so `findLastCopilotReviewCommit`
      // (protocol-helpers.mts, reached via `buildAdvisoryWaitSummary`) can
      // exclude a Copilot "encountered an error" review -- empty here since
      // the input fixture carries no `body`.
      body: '',
    },
  );
  assert.equal(
    normalizeReview({
      submitted_at: '2026-07-31T12:00:00Z',
      updated_at: '2026-07-31T13:00:00Z',
    }).updatedAt,
    '2026-07-31T13:00:00Z',
  );
  // #3015 (Copilot review, PR #3045): the assertion above only exercises
  // an OMITTED body, so it would still pass even if `normalizeReview`
  // accidentally dropped every non-empty REST review body -- the exact
  // path `findLastCopilotReviewCommit` (reached via
  // `buildPreMergeReadinessSummary` -> `buildAdvisoryWaitSummary`) needs
  // to see a Copilot error review's real body text in order to filter it
  // out. Assert the non-empty case is preserved verbatim, using the
  // actual observed Copilot error-review template as the fixture.
  assert.equal(
    normalizeReview({
      submitted_at: '2026-07-31T12:00:00Z',
      body:
        'Copilot encountered an error and was unable to review this pull ' +
        'request. You can try again by re-requesting a review.',
    }).body,
    'Copilot encountered an error and was unable to review this pull ' +
      'request. You can try again by re-requesting a review.',
  );
  // #3262: REST `user.type` must survive normalization. The pre-merge
  // summary feeds these objects to `findLastCopilotReviewCommit`, which
  // fail-closes a bare login against a `[bot]`-suffixed configured login
  // when `author.type` is missing.
  assert.equal(
    normalizeReview({
      user: { login: 'coderabbitai', type: 'Bot' },
    }).author.type,
    'Bot',
  );
});

test('normalizeThread maps a ProviderPort review-thread node, including nested comments', () => {
  // #3269: the comment's own `id` and `lastEditedAt` are threaded through
  // too -- see `normalizeThread`'s own doc comment.
  assert.deepEqual(
    normalizeThread({
      id: 'RT_1',
      isResolved: true,
      resolvedByLogin: 'reviewer-user',
      comments: [
        {
          id: 'PRRC_1',
          body: 'nit: rename this',
          createdAt: '2026-07-31T09:00:00Z',
          updatedAt: '',
          authorLogin: 'reviewer-user',
          pullRequestReviewId: 'PRR_1',
          lastEditedAt: null,
        },
      ],
    }),
    {
      id: 'RT_1',
      isResolved: true,
      resolvedBy: { login: 'reviewer-user' },
      updatedAt: '',
      comments: {
        pageInfo: { hasNextPage: false },
        nodes: [
          {
            id: 'PRRC_1',
            author: { login: 'reviewer-user' },
            body: 'nit: rename this',
            createdAt: '2026-07-31T09:00:00Z',
            updatedAt: '2026-07-31T09:00:00Z',
            pullRequestReview: { id: 'PRR_1' },
            lastEditedAt: null,
          },
        ],
      },
    },
  );
});

test('normalizeThread maps resolvedByLogin to resolvedBy, null when no resolver is known', () => {
  const resolvedByOf = (resolvedByLogin?: string | null) =>
    normalizeThread({
      id: 'RT_2',
      isResolved: true,
      comments: [],
      ...(resolvedByLogin === undefined ? {} : { resolvedByLogin }),
    }).resolvedBy;
  assert.deepEqual(resolvedByOf('reviewer-user'), { login: 'reviewer-user' });
  assert.equal(resolvedByOf(null), null);
  assert.equal(resolvedByOf(undefined), null);
  assert.equal(resolvedByOf(''), null);
});

// ---------------------------------------------------------------------------
// Raw-payload stub-gh CLI smoke (#1708 item 1).
//
// `collectPreMergeReadiness` orchestrates 15+ distinct `gh` calls before
// handing normalized data to the pure `buildPreMergeReadinessSummary`. That
// seam runs only in production -- `tests/pre-merge-readiness.test.mts`
// imports and exercises only the pure summarizers, never this collector.
// This spawns the real built `pre-merge-readiness.mjs` against a stub `gh`
// on PATH (reusing the `cli-entry-smoke.test.mts` pattern) with RAW
// REST/GraphQL payload shapes, covering one clean and one blocked scenario
// that differ in exactly one field (a review thread's `isResolved`), so a
// normalizer or collection-wiring regression changes the final verdict.
//
// Run with `cwd: <empty temp dir>` (not REPO_ROOT): every policy-driven
// gate in `collectPreMergeReadiness` (#2373) resolves `.github/idd/
// config.json` via a trusted-ref `gh api contents` read (the stub's own
// `contents/.github/idd/config.json` handler below), never a local
// worktree file -- an empty `cwd` merely keeps this fixture from
// accidentally picking up a stray local file, it plays no role in config
// resolution itself now. The stub's `contents/` catch-all 404s that read
// by default (schema defaults, same "absent" fail-closed contract as a
// missing local file used to have), which keeps this fixture hermetic
// (independent of this repository's own live config) and -- since
// `forcedHandoff.mode` defaults to `disabled` and `collaboratorTrust`
// defaults to off -- skips the two gh calls that are conditional on those
// policies, keeping the stub's call inventory to exactly what a
// default-policy adopter repository would trigger.
// ---------------------------------------------------------------------------

const OWNER = 'o';
const REPO = 'r';
const REPO_REF = `${OWNER}/${REPO}`;
const PR_NUMBER = 42;
const CLAIM_ISSUE = 7;
const BASE_REF = 'main';

function ndjson(items: unknown[]): string {
  return items.map((item) => JSON.stringify(item)).join('\n');
}

// #2042: `fetchReviewsAndHeadCommit`'s fixture `committedDate`, hoisted to
// module scope so the stub script (which embeds it) and the end-to-end
// assertion below (which checks the parsed value round-tripped correctly)
// share one source of truth instead of two independently-typed literals.
// 1h before this suite's fixed `--now` (2026-08-01T00:00:00Z), well inside
// the 24h default deadline, so `advisoryConvergenceDeadlinePassed` stays
// `false` and this fixture does not perturb either scenario's existing
// `ready`/blockers assertions.
const REVIEWS_AND_HEAD_COMMIT_COMMITTED_DATE = '2026-07-31T23:00:00Z';

/** A repository file the stub serves: its listing entry and raw bytes. */
type RepositoryFixtureFile = {
  path: string;
  file: string;
  sha: string;
  size: number;
};

/**
 * JavaScript for the stub's repository-file routes (#5379). A directory
 * listing is built from the served files, and a raw request returns the
 * file's bytes read from disk. The bytes go out through `writeSync`, so a
 * 100 MB body is written in full before the stub exits. A path that is not
 * served answers 404, the same as the catch-all below.
 */
function buildRepositoryFileRoutes(files: RepositoryFixtureFile[]): string {
  const base = `repos/${REPO_REF}/contents`;
  return [
    `const REPOSITORY_FILES = ${JSON.stringify(files)};`,
    'function writeAllStdout(buffer) {',
    "  const fs = require('node:fs');",
    '  let offset = 0;',
    '  while (offset < buffer.length) {',
    '    offset += fs.writeSync(1, buffer, offset, buffer.length - offset);',
    '  }',
    '}',
    'function listingOf(dir) {',
    "  const prefix = dir === '' ? '' : dir + '/';",
    '  const found = new Map();',
    "  let exists = dir === '';",
    '  for (const file of REPOSITORY_FILES) {',
    '    if (!file.path.startsWith(prefix)) continue;',
    '    exists = true;',
    '    const rest = file.path.slice(prefix.length);',
    "    const slash = rest.indexOf('/');",
    '    if (slash === -1) {',
    "      found.set(rest, { name: rest, path: file.path, type: 'file', size: file.size, sha: file.sha });",
    '    } else {',
    '      const sub = rest.slice(0, slash);',
    "      if (!found.has(sub)) found.set(sub, { name: sub, path: prefix + sub, type: 'dir', size: 0, sha: '0'.repeat(40) });",
    '    }',
    '  }',
    '  return exists ? [...found.values()] : null;',
    '}',
    `if (a(0) === 'api' && String(a(1)).startsWith(${JSON.stringify(base)})) {`,
    "  const endpointPath = String(a(1)).split('?')[0];",
    `  const rest = endpointPath.slice(${JSON.stringify(base)}.length);`,
    "  const wanted = rest === '' ? '' : rest.slice(1).split('/').map((s) => decodeURIComponent(s)).join('/');",
    "  if (a(3) === 'Accept: application/vnd.github.raw') {",
    '    const hit = REPOSITORY_FILES.find((file) => file.path === wanted);',
    '    if (hit === undefined) notFound();',
    "    writeAllStdout(require('node:fs').readFileSync(hit.file));",
    '    process.exit(0);',
    '  }',
    '  const entries = listingOf(wanted);',
    '  if (entries === null) notFound();',
    '  out(JSON.stringify(entries));',
    '}',
    `if (a(0) === 'api' && String(a(1)).startsWith(${JSON.stringify(`repos/${REPO_REF}/collaborators/`)}) && String(a(1)).endsWith('/permission')) out(JSON.stringify({ permission: 'write', role_name: 'write' }));`,
  ].join('\n');
}

/**
 * Build a stub `gh` Node script answering every call
 * `collectPreMergeReadiness` makes for the fixed OWNER/REPO/PR_NUMBER/
 * CLAIM_ISSUE/BASE_REF above, matching on `args[0]`/`args[1]` the same way
 * `cli-entry-smoke.test.mts`'s `discover-readiness-check.mjs` stub does.
 * `threadResolved` is the one field that differs between the clean and
 * blocked scenarios (see the two tests below).
 */
function buildStubGhScript(
  threadResolved: boolean,
  options: {
    closingIssuesReferences?: unknown[];
    // #3298: the PR's own `pulls/{pr}/commits` listing -- collectPreMergeReadiness
    // now always fetches this (previously only under forcedHandoffEnabled),
    // so every scenario needs a route for it; empty (the default) means "no
    // stray commit-message closes."
    commits?: unknown[];
    failOnClaimComments?: boolean;
    configJson?: string;
    oversizedCodeowners?: boolean;
    // #3624: the PR body the readiness snapshot returns, and what `gh search
    // issues` answers for the deferred-follow-up check: an array of hits (the
    // default `[]` keeps every earlier scenario clean), a non-zero exit, or a
    // JSON object printed with exit 0.
    prBody?: string;
    searchIssues?: unknown[] | 'rate-limit' | 'non-array';
    // #5379: the large-file readiness runs (see `runLargeFileReadiness`).
    // `changedFiles` and `reviewerLogins` default to the fixtures above.
    changedFiles?: string[];
    reviewerLogins?: string[];
    claimIssue?: { title: string; body: string };
    repositoryFiles?: RepositoryFixtureFile[];
    invocationLogPath?: string;
  } = {},
): string {
  const prView = {
    headRefOid: 'a'.repeat(40),
    baseRefName: BASE_REF,
    url: `https://github.com/${REPO_REF}/pull/${PR_NUMBER}`,
    author: { login: 'author-user' },
    reviewDecision: 'APPROVED',
    closingIssuesReferences: options.closingIssuesReferences ?? [],
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: 'lint',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'CI',
      },
    ],
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    body: options.prBody ?? '',
  };
  // kurone-kito/idd-skill#4721: the closing-reference read is GraphQL, not a
  // `pr view --json` field. A reference without its own repository defaults
  // to this repository, the same-repository close these fixtures describe.
  const [refOwner = '', refName = ''] = REPO_REF.split('/');
  const closingReferencesPayload = {
    data: {
      repository: {
        pullRequest: {
          headRefOid: prView.headRefOid,
          closingIssuesReferences: {
            nodes: (options.closingIssuesReferences ?? []).map((ref) => ({
              repository: { name: refName, owner: { login: refOwner } },
              ...(ref as Record<string, unknown>),
            })),
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  };
  const searchIssues = options.searchIssues ?? [];
  const reviewerLogins = options.reviewerLogins ?? ['reviewer-user'];
  const reviews = reviewerLogins.map((login) => ({
    state: 'APPROVED',
    user: { login },
    submitted_at: '2026-07-31T12:00:00Z',
    commit_id: prView.headRefOid,
  }));
  const prComments = [
    {
      id: 1,
      node_id: 'IC_kwDOexample001',
      body: 'looks good',
      created_at: '2026-07-31T11:00:00Z',
      user: { login: 'commenter-user' },
    },
  ];
  const claimComments = [
    {
      id: 2,
      node_id: 'IC_kwDOclaim002',
      body: '<!-- claimed-by: {"claimId":"c1","agentId":"a1"} -->',
      created_at: '2026-07-30T10:00:00Z',
      user: { login: 'claimant-user' },
    },
  ];
  const changedFiles = (
    options.changedFiles ?? ['src/scripts/example.mts']
  ).map((filename) => ({ filename }));
  const reviewThreadsPayload = {
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'RT_1',
                isResolved: threadResolved,
                comments: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                  nodes: [
                    {
                      body: 'nit: rename this',
                      createdAt: '2026-07-31T09:00:00Z',
                      author: { login: 'reviewer-user' },
                      pullRequestReview: { id: 'PRR_1' },
                    },
                  ],
                },
              },
            ],
          },
        },
      },
    },
  };
  // #2042: `fetchReviewsAndHeadCommit` (review-clause.mts) issues its OWN
  // `gh api graphql` call, distinct from the review-threads query above.
  // The stub script below matches each query on a field name unique to it
  // (`reviewThreads` here, `committedDate` for this payload) rather than
  // "the other query didn't match" -- so a third, genuinely unexpected
  // GraphQL call falls through to the script's final `unexpected gh
  // invocation` failure instead of silently receiving whichever fixture
  // happened to be the catch-all.
  const reviewsAndHeadCommitPayload = {
    data: {
      repository: {
        pullRequest: {
          reviews: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: reviewerLogins.map((login) => ({
              commit: { oid: prView.headRefOid },
              submittedAt: '2026-07-31T12:00:00Z',
              author: { login, __typename: 'User' },
              comments: { totalCount: 0 },
              body: '',
            })),
          },
          commits: {
            nodes: [
              {
                commit: {
                  committedDate: REVIEWS_AND_HEAD_COMMIT_COMMITTED_DATE,
                },
              },
            ],
          },
        },
      },
    },
  };

  // Each branch below matches one distinct call `collectPreMergeReadiness`
  // makes. An unmatched call falls through to the final handler, which
  // fails loudly instead of hanging (mirrors cli-entry-smoke.test.mts) --
  // except the `api user`/`api app` reads, which go through `safeGhText`
  // (gh-exec.mts) and so degrade silently to `''` on any failure, including
  // this stub's own "unexpected invocation" exit; harmless here since none
  // of this suite's assertions depend on viewerLogin/viewerAppSlug, but an
  // arg-shape drift on those two specific calls alone would not turn red.
  return `const rawArgs = process.argv.slice(2);
// gh-exec inserts "--hostname <host>" right after "api" on a GHES host. Drop
// the pair, so every route below matches on the endpoint at index 1 and the
// raw header at index 3 on any host.
const args = rawArgs[0] === 'api' && rawArgs[1] === '--hostname'
  ? ['api', ...rawArgs.slice(3)]
  : rawArgs;
const a = (i) => args[i];
${
  options.invocationLogPath === undefined
    ? ''
    : `require('node:fs').appendFileSync(${JSON.stringify(options.invocationLogPath)}, JSON.stringify(args) + '\\n');`
}
function out(text) { process.stdout.write(text); process.exit(0); }
function notFound() { process.stderr.write('gh: Not Found (HTTP 404)\\n'); process.exit(1); }

if (a(0) === 'search' && a(1) === 'issues') {
  ${
    searchIssues === 'rate-limit'
      ? "process.stderr.write('gh: HTTP 403: API rate limit exceeded\\n'); process.exit(1);"
      : searchIssues === 'non-array'
        ? `out(${JSON.stringify(JSON.stringify({ message: 'API rate limit exceeded' }))});`
        : `out(${JSON.stringify(JSON.stringify(searchIssues))});`
  }
}
if (a(0) === 'api' && a(1) === 'user') out(${JSON.stringify('viewer-user')});
if (a(0) === 'api' && a(1) === 'app') out('');
if (a(0) === 'pr' && a(1) === 'view' && a(2) === '${String(PR_NUMBER)}') out(${JSON.stringify(JSON.stringify(prView))});
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}`}') out(${JSON.stringify(BASE_REF)});
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/rules/branches/${BASE_REF}`}') out('');
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/branches/${BASE_REF}/protection`}') out('{}');
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/pulls/${PR_NUMBER}/reviews`}') out(${JSON.stringify(ndjson(reviews))});
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/pulls/${PR_NUMBER}/requested_reviewers`}') out('{"users":[]}');
// The scope-overrun audit reads the PR head branch here, from the production
// adapter's "repos/<o>/<r>/pulls/<n> --jq .head.ref" call (issue #5379 review).
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/pulls/${PR_NUMBER}`}') out('issue/${CLAIM_ISSUE}-smoke-branch\\n');
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/issues/${PR_NUMBER}/timeline`}') out('');
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/issues/${PR_NUMBER}/comments`}') out(${JSON.stringify(ndjson(prComments))});
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/issues/${CLAIM_ISSUE}/comments`}') {
  ${options.failOnClaimComments ? "process.stderr.write('claim comments must not be fetched under --claimless\\\\n'); process.exit(1);" : `out(${JSON.stringify(ndjson(claimComments))});`}
}
if (a(0) === 'api' && a(1) === 'graphql' && args.join(' ').includes('closingIssuesReferences')) out(${JSON.stringify(JSON.stringify(closingReferencesPayload))});
if (a(0) === 'api' && a(1) === 'graphql' && args.join(' ').includes('reviewThreads')) out(${JSON.stringify(JSON.stringify(reviewThreadsPayload))});
if (a(0) === 'api' && a(1) === 'graphql' && args.join(' ').includes('committedDate')) out(${JSON.stringify(JSON.stringify(reviewsAndHeadCommitPayload))});
// #3590: includeEditState pages a GraphQL comments connection. The
// number= variable selects the PR conversation or the claim issue.
if (a(0) === 'api' && a(1) === 'graphql' && args.join(' ').includes('databaseId')) {
  const numberArg = args.find((value) => String(value).startsWith('number='));
  const number = numberArg ? String(numberArg).slice('number='.length) : '';
  const source = number === '${String(PR_NUMBER)}'
    ? ${JSON.stringify(prComments)}
    : ${JSON.stringify(claimComments)};
  const nodes = source.map((row) => ({
    id: row.node_id,
    databaseId: row.id,
    body: row.body,
    createdAt: row.created_at,
    updatedAt: row.updated_at || row.created_at,
    lastEditedAt: null,
    author: { login: row.user.login, __typename: 'User' },
  }));
  const connection = {
    nodes,
    pageInfo: { hasNextPage: false, endCursor: null },
  };
  const asIssue = number !== '${String(PR_NUMBER)}';
  out(JSON.stringify({
    data: {
      repository: {
        issue: asIssue ? { comments: connection } : null,
        pullRequest: asIssue ? null : { comments: connection },
      },
    },
  }));
}
if (a(0) === 'api' && a(1) === 'graphql' && args.join(' ').includes('nodes(ids:')) {
  const requestedIds = args
    .filter((value) => value.startsWith('ids[]='))
    .map((value) => value.slice('ids[]='.length));
  out(JSON.stringify({
    data: {
      nodes: requestedIds.map((id) => ({ id, lastEditedAt: null })),
    },
  }));
}
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/pulls/${PR_NUMBER}/files`}') out(${JSON.stringify(ndjson(changedFiles))});
if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/pulls/${PR_NUMBER}/commits`}') out(${JSON.stringify(ndjson(options.commits ?? []))});
${
  options.configJson !== undefined
    ? `if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/contents/.github/idd/config.json`}') out(${JSON.stringify(Buffer.from(options.configJson, 'utf8').toString('base64'))});`
    : ''
}
${
  options.oversizedCodeowners === true
    ? `if (a(0) === 'api' && String(a(1)).startsWith('${`repos/${REPO_REF}/contents/.github?ref=`}')) out(${JSON.stringify(JSON.stringify([{ name: 'CODEOWNERS', type: 'file', size: 104857601, sha: 'a'.repeat(40) }]))});`
    : ''
}
${
  options.claimIssue === undefined
    ? ''
    : `if (a(0) === 'api' && a(1) === '${`repos/${REPO_REF}/issues/${CLAIM_ISSUE}`}') out(${JSON.stringify(JSON.stringify({ number: CLAIM_ISSUE, title: options.claimIssue.title, body: options.claimIssue.body, state: 'open', labels: [] }))});`
}
${
  options.repositoryFiles === undefined
    ? ''
    : buildRepositoryFileRoutes(options.repositoryFiles)
}
// The root directory listing is an empty array, so a root-level path is absent (#5342).
if (a(0) === 'api' && (a(1) === '${`repos/${REPO_REF}/contents`}' || String(a(1)).startsWith('${`repos/${REPO_REF}/contents?`}'))) out('[]');
if (a(0) === 'api' && String(a(1)).startsWith('${`repos/${REPO_REF}/contents/`}')) notFound();
process.stderr.write('unexpected gh invocation: ' + args.join(' ') + '\\n');
process.exit(1);
`;
}

function runPreMergeReadinessSmoke(
  threadResolved: boolean,
  options: {
    configJson?: string;
    oversizedCodeowners?: boolean;
    closingIssuesReferences?: unknown[];
    prBody?: string;
    searchIssues?: unknown[] | 'rate-limit' | 'non-array';
  } = {},
): Record<string, unknown> {
  const cwdRoot = mkdtempSync(join(tmpdir(), 'idd-pre-merge-readiness-cwd-'));
  // #2373: `configJson` is served from the stub's own
  // `contents/.github/idd/config.json` GET response, not a local
  // `cwdRoot` file -- `collectPreMergeReadiness` now resolves every
  // policy-driven gate from a trusted-ref Contents API read, never the
  // PR worktree's own copy.
  const restore = stubExecutable(
    'gh',
    buildStubGhScript(threadResolved, {
      configJson: options.configJson,
      oversizedCodeowners: options.oversizedCodeowners,
      closingIssuesReferences: options.closingIssuesReferences,
      prBody: options.prBody,
      searchIssues: options.searchIssues,
    }),
  );
  try {
    const output = execFileSync(
      process.execPath,
      [
        join(REPO_ROOT, 'scripts/pre-merge-readiness.mjs'),
        '--pr',
        String(PR_NUMBER),
        '--claim-issue',
        String(CLAIM_ISSUE),
        '--owner',
        OWNER,
        '--repo',
        REPO,
        '--now',
        '2026-08-01T00:00:00Z',
      ],
      {
        cwd: cwdRoot,
        encoding: 'utf8',
        env: { ...process.env },
        timeout: 60_000,
      },
    );

    assert.doesNotMatch(
      output,
      /ReferenceError|before initialization/,
      'CLI output must not carry a load-time ReferenceError',
    );
    return JSON.parse(output) as Record<string, unknown>;
  } finally {
    restore();
    rmSync(cwdRoot, { recursive: true, force: true });
  }
}

// Full "ready: true" would additionally require faithfully replicating this
// repo's review-watermark and claim-marker comment grammar (their own
// protocols, already covered by buildPreMergeReadinessSummary's own pure
// unit tests in tests/pre-merge-readiness.test.mts) -- out of scope here.
// These assertions instead target report fields that are direct,
// observable passthroughs of one specific normalizer's output, so a
// mutated field mapping in normalizeComment, normalizeReview, or
// normalizeThread changes a concrete assertion below (verified manually
// against a mutated build; see the PR description).
test('pre-merge-readiness.mjs CLI: clean scenario collects and normalizes raw gh payloads end-to-end', () => {
  // #3298: closingIssuesReferences matches the claimed issue so this truly
  // "clean" scenario does not pick up a spurious closing-set mismatch (the
  // stub's own default closingIssuesReferences is empty, which would
  // otherwise read as the claimed issue's closing keyword never having
  // registered).
  const report = runPreMergeReadinessSmoke(true, {
    closingIssuesReferences: [{ number: CLAIM_ISSUE }],
  });

  // normalizeComment: id/author.login/createdAt/body flow into
  // unrepliedComments.
  assert.deepEqual(report.unrepliedComments, {
    count: 1,
    items: [
      {
        id: '1',
        authorLogin: 'commenter-user',
        createdAt: '2026-07-31T11:00:00Z',
        bodyPreview: 'looks good',
      },
    ],
  });

  // normalizeReview: author.login/state/submittedAt flow into
  // reviewerStates.latestByAuthor.
  const reviewerStates = report.reviewerStates as {
    latestByAuthor: { login: string; state: string; submittedAt: string }[];
  };
  assert.deepEqual(reviewerStates.latestByAuthor, [
    {
      login: 'reviewer-user',
      state: 'APPROVED',
      submittedAt: '2026-07-31T12:00:00Z',
      isHuman: true,
      isAdvisoryBot: false,
      isCodeowner: false,
      isRequiredReviewer: false,
    },
  ]);

  // normalizeThread: isResolved and the real thread id both flow into
  // dispositionEvidence.missingThreads. #2696: the raw GraphQL node's
  // `id: 'RT_1'` (see `reviewThreadsPayload` above) now survives
  // `ProviderPort.listChangeRequestReviewThreadsWithComments` and this
  // file's own `normalizeThread` -- previously both dropped it, forcing
  // the positional `thread-${index+1}` fallback even though the id was
  // already fetched and available.
  const threads = report.threads as { unresolvedCount: number };
  assert.equal(threads.unresolvedCount, 0);
  const dispositionEvidence = report.dispositionEvidence as {
    missingThreads: { id: string; isResolved: boolean }[];
  };
  assert.equal(dispositionEvidence.missingThreads[0]?.id, 'RT_1');
  assert.equal(dispositionEvidence.missingThreads[0]?.isResolved, true);

  // #2042: `fetchReviewsAndHeadCommit`'s own `gh api graphql` call must
  // receive `reviewsAndHeadCommitPayload`, not `reviewThreadsPayload` --
  // asserting the parsed `headCommittedAt` end-to-end catches a stub (or
  // production query) drift that would otherwise silently leave this call
  // site fed the wrong payload shape (it would parse to `''`/"none"
  // without failing this test, the exact gap #2042 closes).
  const precondition = report.advisoryConvergenceWaiverPrecondition as {
    headCommittedAt: string;
  };
  assert.equal(
    precondition.headCommittedAt,
    REVIEWS_AND_HEAD_COMMIT_COMMITTED_DATE,
  );

  // #3624: the real adapter's strict `gh search issues` call is answered by
  // the stub's `[]`, so the deferred-follow-up check ran and verified an
  // empty result. Without a `search issues` route this whole file would read
  // `deferred-followup-unverified` on every `--claim-issue` run.
  assert.deepEqual(report.deferFollowUps, {
    checked: true,
    unverifiedReason: null,
    items: [],
  });
  assert.equal(
    deferGateNames(report).filter((gate) => gate.startsWith('deferred-'))
      .length,
    0,
  );
});

// #3624: the deferred-follow-up check goes through the real gh adapter here
// (the stub's `search issues` route), so these cases cover what the fake
// provider cannot: the exact `--json number,body,labels,state` payload shape
// (lowercase `state`, `labels: [{name}]`), and a non-zero exit or a non-array
// body from `gh` reading as unverified rather than as zero hits.
const DEFER_SMOKE_MARKER =
  '<!-- idd-skill-authoring-defer-source: review-fix-loop-cutoff -->';

function deferSmokeHit(number: number) {
  return {
    number,
    state: 'open',
    labels: [{ name: 'status:authoring' }],
    body: [
      DEFER_SMOKE_MARKER,
      '',
      `Refs #${CLAIM_ISSUE}`,
      '',
      '## Background',
    ].join('\n'),
  };
}

function deferGateNames(report: Record<string, unknown>): string[] {
  return (report.blockers as { gate: string }[]).map((blocker) => blocker.gate);
}

test('pre-merge-readiness.mjs CLI: an open marked follow-up the PR never names blocks with deferred-followup-unreconciled through the real gh adapter (#3624)', () => {
  const report = runPreMergeReadinessSmoke(true, {
    closingIssuesReferences: [{ number: CLAIM_ISSUE }],
    searchIssues: [deferSmokeHit(12)],
  });
  assert.deepEqual(report.deferFollowUps, {
    checked: true,
    unverifiedReason: null,
    items: [
      {
        number: 12,
        heldByAuthoringLabel: true,
        origin: CLAIM_ISSUE,
        reconciled: false,
      },
    ],
  });
  assert.ok(deferGateNames(report).includes('deferred-followup-unreconciled'));
  assert.ok(!deferGateNames(report).includes('deferred-followup-unverified'));
  assert.equal(report.ready, false);
});

test('pre-merge-readiness.mjs CLI: naming the follow-up in the PR body reconciles it through the real gh adapter (#3624)', () => {
  const report = runPreMergeReadinessSmoke(true, {
    closingIssuesReferences: [{ number: CLAIM_ISSUE }],
    searchIssues: [deferSmokeHit(12)],
    prBody: `Closes #${CLAIM_ISSUE}\n\nDeferred a review finding to #12.`,
  });
  const evidence = report.deferFollowUps as {
    checked: boolean;
    items: { number: number; reconciled: boolean }[];
  };
  assert.equal(evidence.checked, true);
  assert.deepEqual(
    evidence.items.map((item) => [item.number, item.reconciled]),
    [[12, true]],
  );
  assert.ok(
    !deferGateNames(report).some((gate) =>
      gate.startsWith('deferred-followup-'),
    ),
    deferGateNames(report).join(),
  );
});

test('pre-merge-readiness.mjs CLI: a failing follow-up search reads as deferred-followup-unverified, never as zero hits (#3624)', () => {
  const report = runPreMergeReadinessSmoke(true, {
    closingIssuesReferences: [{ number: CLAIM_ISSUE }],
    searchIssues: 'rate-limit',
  });
  const evidence = report.deferFollowUps as {
    checked: boolean;
    unverifiedReason: string;
    items: unknown[];
  };
  assert.equal(evidence.checked, false);
  assert.match(evidence.unverifiedReason, /follow-up search failed/);
  assert.deepEqual(evidence.items, []);
  assert.ok(deferGateNames(report).includes('deferred-followup-unverified'));
  assert.equal(report.ready, false);
});

test('pre-merge-readiness.mjs CLI: a non-array follow-up search body reads as deferred-followup-unverified (#3624)', () => {
  const report = runPreMergeReadinessSmoke(true, {
    closingIssuesReferences: [{ number: CLAIM_ISSUE }],
    searchIssues: 'non-array',
  });
  const evidence = report.deferFollowUps as {
    checked: boolean;
    unverifiedReason: string;
  };
  assert.equal(evidence.checked, false);
  assert.match(evidence.unverifiedReason, /follow-up search failed/);
  assert.ok(deferGateNames(report).includes('deferred-followup-unverified'));
});

// #2319's isolation acceptance criterion: the read-only provider-health
// classifier's `providerHealth` policy object must change no existing
// merge-readiness output. Runs the identical clean-scenario stub twice --
// once with no config.json (the baseline every other test in this file
// already exercises), once with a config.json that both satisfies the
// policy schema's required fields and configures a non-default
// `providerHealth` value -- and asserts the parsed reports are byte-
// identical, since `pre-merge-readiness.mts` never reads this key.
test('pre-merge-readiness.mjs CLI: a configured providerHealth policy changes no existing output field (#2319 isolation)', () => {
  // #3298: same closing-set fix as the clean-scenario test above, applied
  // identically to both calls so the byte-identical assertion below still
  // isolates providerHealth alone.
  const closingIssuesReferences = [{ number: CLAIM_ISSUE }];
  const baseline = runPreMergeReadinessSmoke(true, { closingIssuesReferences });
  const withProviderHealth = runPreMergeReadinessSmoke(true, {
    closingIssuesReferences,
    configJson: JSON.stringify({
      iddVersion: '1.0.0',
      markerPrefix: 'idd-skill',
      mergePolicy: 'fully_autonomous_merge',
      reviewPolicy: 'copilot-advisory',
      threadResolutionPolicy: 'fast-agent-resolve',
      claimTiming: { staleAge: 'PT24H', heartbeatInterval: 'PT12H' },
      trustedMarkerActors: [],
      commands: {
        'install-deps': 'true',
        'fix-validate': 'npx biome check --write',
        'pre-push-validate': 'npx biome check',
        'post-fix-validate': 'npx biome check --write && npx markdownlint-cli2',
      },
      providerHealth: { minCorroboratingPrs: 5, samplingWindow: 'PT6H' },
    }),
  });
  assert.deepEqual(withProviderHealth, baseline);
});

test('pre-merge-readiness.mjs CLI: --claimless on an empty-references PR skips claim fetch (#2017)', () => {
  const cwdRoot = mkdtempSync(join(tmpdir(), 'idd-pre-merge-claimless-cwd-'));
  const restore = stubExecutable(
    'gh',
    buildStubGhScript(true, { failOnClaimComments: true }),
  );
  try {
    const output = execFileSync(
      process.execPath,
      [
        join(REPO_ROOT, 'scripts/pre-merge-readiness.mjs'),
        '--pr',
        String(PR_NUMBER),
        '--claimless',
        '--owner',
        OWNER,
        '--repo',
        REPO,
        '--now',
        '2026-08-01T00:00:00Z',
      ],
      {
        cwd: cwdRoot,
        encoding: 'utf8',
        env: { ...process.env },
        timeout: 60_000,
      },
    );
    const report = JSON.parse(output) as {
      claim: {
        reason: string;
        claimLost: boolean;
        expectedClaimId: string;
        activeClaim: { claimId: string };
      };
      ci: unknown;
      reviewCurrency: unknown;
      advisoryWait: unknown;
      threads: unknown;
      branchCurrency: unknown;
    };
    assert.equal(report.claim.reason, 'not-applicable');
    assert.equal(report.claim.claimLost, false);
    assert.equal(report.claim.expectedClaimId, 'none');
    assert.equal(report.claim.activeClaim.claimId, 'none');
    assert.ok(report.ci);
    assert.ok(report.reviewCurrency);
    assert.ok(report.advisoryWait);
    assert.ok(report.threads);
    assert.ok(report.branchCurrency);
  } finally {
    restore();
    rmSync(cwdRoot, { recursive: true, force: true });
  }
});

// #2707: the CLI entrypoint now catches this throw and emits a structured
// `{ error, hint? }` JSON object on stdout with a non-zero exit code,
// instead of an uncaught-exception stack trace on stderr -- assert against
// the parsed stdout JSON (execFileSync still throws on the non-zero exit;
// only where the error text lives changed).
test('pre-merge-readiness.mjs CLI: --claimless fails closed when closingIssuesReferences is non-empty (#2017)', () => {
  const cwdRoot = mkdtempSync(
    join(tmpdir(), 'idd-pre-merge-claimless-fail-cwd-'),
  );
  const restore = stubExecutable(
    'gh',
    buildStubGhScript(true, {
      closingIssuesReferences: [{ number: 99 }],
      failOnClaimComments: true,
    }),
  );
  try {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            join(REPO_ROOT, 'scripts/pre-merge-readiness.mjs'),
            '--pr',
            String(PR_NUMBER),
            '--claimless',
            '--owner',
            OWNER,
            '--repo',
            REPO,
            '--now',
            '2026-08-01T00:00:00Z',
          ],
          {
            cwd: cwdRoot,
            encoding: 'utf8',
            env: { ...process.env },
            timeout: 60_000,
          },
        ),
      (error: unknown) => {
        const stdout = (error as { stdout?: string }).stdout ?? '';
        const parsed = JSON.parse(stdout) as { error: string; hint?: string };
        assert.match(parsed.error, /closingIssuesReferences/);
        assert.equal(parsed.hint, undefined);
        return true;
      },
    );
  } finally {
    restore();
    rmSync(cwdRoot, { recursive: true, force: true });
  }
});

// #2707 (CodeRabbit review on PR #2731): the sibling `renderCliUsageError`
// unit test in pre-merge-readiness.test.mts covers the hinted shape as a
// pure function, but not the actual subprocess boundary -- this exercises
// the real CLI entrypoint end-to-end for the missing-claim-issue case (no
// gh stub needed: collectPreMergeReadiness throws this before any gh call).
test('pre-merge-readiness.mjs CLI: neither --claim-issue nor --claimless names --claimless as the fix (#2707)', () => {
  const cwdRoot = mkdtempSync(
    join(tmpdir(), 'idd-pre-merge-missing-claim-cwd-'),
  );
  try {
    assert.throws(
      () =>
        execFileSync(
          process.execPath,
          [
            join(REPO_ROOT, 'scripts/pre-merge-readiness.mjs'),
            '--pr',
            '1',
            '--owner',
            OWNER,
            '--repo',
            REPO,
          ],
          {
            cwd: cwdRoot,
            encoding: 'utf8',
            env: { ...process.env },
            timeout: 60_000,
          },
        ),
      (error: unknown) => {
        const stdout = (error as { stdout?: string }).stdout ?? '';
        const parsed = JSON.parse(stdout) as { error: string; hint?: string };
        assert.match(parsed.error, /missing required --claim-issue/);
        assert.match(parsed.hint ?? '', /--claimless/);
        assert.notEqual((error as { status?: number }).status, 0);
        return true;
      },
    );
  } finally {
    rmSync(cwdRoot, { recursive: true, force: true });
  }
});

test('pre-merge-readiness.mjs CLI: blocked scenario (one unresolved review thread) surfaces it end-to-end', () => {
  // #3298: same closing-set fix as the clean-scenario test above, so the
  // only NEW blocker this scenario's flipped field adds is
  // "unresolved-threads" -- not an incidental closing-set mismatch from the
  // stub's own default empty closingIssuesReferences.
  const report = runPreMergeReadinessSmoke(false, {
    closingIssuesReferences: [{ number: CLAIM_ISSUE }],
  });

  const threads = report.threads as { unresolvedCount: number };
  assert.equal(threads.unresolvedCount, 1);
  const dispositionEvidence = report.dispositionEvidence as {
    missingThreads: { id: string; isResolved: boolean }[];
  };
  assert.equal(dispositionEvidence.missingThreads[0]?.isResolved, false);

  // The clean scenario is *also* `ready: false` here (replicating the
  // review-watermark/claim-marker grammar needed for a full ready:true is
  // out of scope, see the block comment above), so asserting `ready` alone
  // would not discriminate between the two scenarios. Assert the ONE gate
  // this scenario's flipped field should add instead.
  const blockers = report.blockers as { gate: string }[];
  assert.ok(
    blockers.some((blocker) => blocker.gate === 'unresolved-threads'),
    `expected an "unresolved-threads" blocker, got: ${JSON.stringify(blockers)}`,
  );
});

// ---------------------------------------------------------------------------
// Fake-provider collection wiring (#2267 AC4: "unit tests exercise the
// PR-facing state machine with a fake provider ... without network access").
// The stub-gh CLI tests above already exercise the real, built .mjs process
// end to end; this test instead drives collectPreMergeReadiness IN-PROCESS
// against createFakeProviderAdapter -- proving createPort's injection seam
// actually wires every port call this file makes through to a fake, with
// zero gh subprocess and zero live network access. Deliberately narrow (one
// blocked scenario covering the two AC4-named conditions this file's own
// state machine can produce: an unreadable CI/branch-governance read and an
// unresolved review thread) -- the pure summarizer's exhaustive gate matrix
// is already covered by buildPreMergeReadinessSummary's own direct unit
// tests above in tests/pre-merge-readiness.test.mts.
// ---------------------------------------------------------------------------

test('collectPreMergeReadiness against a fake provider: unreadable CI governance + an unresolved thread block, with no gh process spawned', () => {
  const cwdRoot = mkdtempSync(join(tmpdir(), 'idd-pre-merge-fake-provider-'));
  const originalCwd = process.cwd();
  try {
    // Hermetic: an unpatched cwd would read THIS repo's own live
    // .github/idd/config.json (mergePolicy: fully_autonomous_merge, etc.)
    // during collection, since collectPreMergeReadiness resolves every
    // policy read relative to process.cwd(), not this script's location
    // (same rationale as runPreMergeReadinessSmoke's empty cwdRoot above).
    process.chdir(cwdRoot);

    const port = createFakeProviderAdapter({
      changeRequestReadinessSnapshots: {
        42: {
          headSha: 'a'.repeat(40),
          baseRefName: 'main',
          url: 'https://github.com/o/r/pull/42',
          authorLogin: 'author-user',
          reviewDecision: null,
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              name: 'lint',
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
              completedAt: '2026-08-01T00:00:00Z',
              workflowName: 'CI',
            },
          ],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          closingIssuesReferences: [],
        },
      },
      // listBranchRules/getBranchProtection deliberately absent -- the fake
      // resolves both to {outcome:'not-found'}, which fetchGovernanceJson
      // (trustEmptyProtectionReads defaults to false with no config.json)
      // classifies as unreadable, producing a real "ci" blocker without
      // needing to replicate a required-check-mismatch fixture.
      reviewThreadsWithComments: {
        42: [
          {
            id: 'RT_unresolved',
            isResolved: false,
            comments: [
              {
                body: 'please address this',
                createdAt: '2026-07-31T09:00:00Z',
                updatedAt: '2026-07-31T09:00:00Z',
                authorLogin: 'reviewer-user',
                pullRequestReviewId: null,
              },
            ],
          },
        ],
      },
      reviewsWithHeadCommitDate: {
        42: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
      },
    });

    const report = collectPreMergeReadiness(
      [
        '--pr',
        '42',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-08-01T00:00:00Z',
      ],
      () => port,
      // #2373: this file's own "no gh process spawned" contract now also
      // covers the trusted-ref config read -- stub it to "absent, use
      // defaults" instead of letting the default loadTrustedIddConfig
      // spawn a real gh process.
      () => null,
    );

    const ciReport = report.ci as { protectionReadsUnreadable: boolean };
    assert.equal(ciReport.protectionReadsUnreadable, true);
    const threadsReport = report.threads as { unresolvedCount: number };
    assert.equal(threadsReport.unresolvedCount, 1);
    const blockers = report.blockers as { gate: string }[];
    assert.ok(
      blockers.some((blocker) => blocker.gate === 'ci'),
      `expected a "ci" blocker, got: ${JSON.stringify(blockers)}`,
    );
    assert.ok(
      blockers.some((blocker) => blocker.gate === 'unresolved-threads'),
      `expected an "unresolved-threads" blocker, got: ${JSON.stringify(blockers)}`,
    );
  } finally {
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
});

test('collectPreMergeReadiness against a fake provider: a required check reporting FAILURE blocks readiness, with readable governance and no gh process spawned', () => {
  // Complements the "unreadable CI governance" fake-provider test above
  // (#2267 AC4 review): that test's protectionReadsUnreadable: true short-
  // circuits the CI gate before any individual check's conclusion is ever
  // classified, so it cannot exercise summarizeRequiredChecks's own
  // pending/failing-check path. This test instead supplies a readable
  // branchRules fixture naming "lint" as required, then reports a
  // COMPLETED/FAILURE check-run for it -- classifyCiChecks
  // (protocol-helpers.mts) buckets that as status: 'failed', which is
  // distinct from the unreadable-governance case's own generic "not all
  // passing" cause.
  const cwdRoot = mkdtempSync(join(tmpdir(), 'idd-pre-merge-fake-ci-failed-'));
  const originalCwd = process.cwd();
  try {
    process.chdir(cwdRoot);

    const port = createFakeProviderAdapter({
      changeRequestReadinessSnapshots: {
        42: {
          headSha: 'a'.repeat(40),
          baseRefName: 'main',
          url: 'https://github.com/o/r/pull/42',
          authorLogin: 'author-user',
          reviewDecision: null,
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              name: 'lint',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              completedAt: '2026-08-01T00:00:00Z',
              workflowName: 'CI',
            },
          ],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          closingIssuesReferences: [],
        },
      },
      branchRules: {
        'o/r/main': [
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: 'lint' }] },
          },
        ],
      },
      branchProtection: { 'o/r/main': {} },
      reviewThreadsWithComments: { 42: [] },
      reviewsWithHeadCommitDate: {
        42: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
      },
    });

    const report = collectPreMergeReadiness(
      [
        '--pr',
        '42',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-08-01T00:00:00Z',
      ],
      () => port,
      // #2373: see the sibling "unreadable CI governance" test above for
      // why this stub is needed to keep "no gh process spawned" true.
      () => null,
    );

    const ciReport = report.ci as {
      protectionReadsUnreadable: boolean;
      status: string;
      requiredChecksPassing: boolean;
    };
    assert.equal(ciReport.protectionReadsUnreadable, false);
    assert.equal(ciReport.status, 'failed');
    assert.equal(ciReport.requiredChecksPassing, false);
    const blockers = report.blockers as { gate: string }[];
    assert.ok(
      blockers.some((blocker) => blocker.gate === 'ci'),
      `expected a "ci" blocker, got: ${JSON.stringify(blockers)}`,
    );
  } finally {
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
});

// kurone-kito/idd-skill#3246 (E2 critique, C1 round 2): every `edited`-bucket
// test elsewhere in this repository (tests/pre-merge-readiness.test.mts)
// exercises `summarizeExternalCheckWaivers` or `buildPreMergeReadinessSummary`
// with a hand-built comment list -- none proves `collectPreMergeReadiness`'s
// own `port.listWorkItemComments(prNumber, { includeEditState: true })` wiring
// genuinely carries a fixture's `lastEditedAt` through to the report a real
// GitHub-backed run would produce. The sibling `advisory-convergence.mts`
// collector already got exactly this negative-control end-to-end test
// ("C1 round 2" in tests/advisory-convergence-fake-provider.test.mts); this
// closes the same gap for `pre-merge-readiness.mts`.
test('collectPreMergeReadiness against a fake provider: a body-edited external-check-waiver comment never covers a failing required check (kurone-kito/idd-skill#3246, C1 round 2)', () => {
  const cwdRoot = mkdtempSync(
    join(tmpdir(), 'idd-pre-merge-fake-edited-waiver-'),
  );
  const originalCwd = process.cwd();
  try {
    process.chdir(cwdRoot);

    const waiverBody = renderExternalCheckWaiverComment({
      agentId: 'claude-test',
      claimId: 'none',
      headSha: 'a'.repeat(40),
      checkSelector: 'lint',
      reason: 'lint flaked on an unrelated infra outage',
      expiresAt: '2099-01-01T00:00:00Z',
      actor: 'kurone-kito',
    });

    const port = createFakeProviderAdapter({
      changeRequestReadinessSnapshots: {
        42: {
          headSha: 'a'.repeat(40),
          baseRefName: 'main',
          url: 'https://github.com/o/r/pull/42',
          authorLogin: 'author-user',
          reviewDecision: null,
          statusCheckRollup: [
            {
              __typename: 'CheckRun',
              name: 'lint',
              status: 'COMPLETED',
              conclusion: 'FAILURE',
              completedAt: '2026-08-01T00:00:00Z',
              workflowName: 'CI',
            },
          ],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          closingIssuesReferences: [],
        },
      },
      branchRules: {
        'o/r/main': [
          {
            type: 'required_status_checks',
            parameters: { required_status_checks: [{ context: 'lint' }] },
          },
        ],
      },
      branchProtection: { 'o/r/main': {} },
      reviewThreadsWithComments: { 42: [] },
      reviewsWithHeadCommitDate: {
        42: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
      },
      comments: {
        42: [
          {
            id: 1,
            body: waiverBody,
            createdAt: '2026-08-01T00:00:00Z',
            updatedAt: '2026-08-01T00:00:00Z',
            authorLogin: 'kurone-kito',
            // GitHub reports this waiver's body was edited after posting --
            // resolved only because `includeEditState: true` is genuinely
            // threaded through this collector's own comment read, not
            // hand-built into the test's input like every other #3246 test
            // in tests/pre-merge-readiness.test.mts.
            lastEditedAt: '2026-08-01T00:05:00Z',
          },
        ],
      },
      changedFiles: { 42: [] },
    });

    const report = collectPreMergeReadiness(
      [
        '--pr',
        '42',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-08-01T00:10:00Z',
      ],
      () => port,
      () =>
        ({
          ciGate: {
            externalCheckWaivers: { mode: 'maintainer-authorized' },
            externalChecks: {
              waivable: [{ selector: 'lint', matchMode: 'exact' }],
            },
          },
        }) as never,
    );

    const waiverEvidence = report.waiverEvidence as {
      valid: unknown[];
      edited: { authorLogin: string; editState: string }[];
    };
    assert.equal(waiverEvidence.valid.length, 0);
    assert.equal(waiverEvidence.edited.length, 1);
    assert.equal(waiverEvidence.edited[0].authorLogin, 'kurone-kito');
    assert.equal(waiverEvidence.edited[0].editState, 'edited');

    const ciReport = report.ci as {
      status: string;
      requiredChecksPassing: boolean;
      checks: { name: string; coveredByWaiver?: boolean }[];
    };
    assert.equal(ciReport.status, 'failed');
    assert.equal(ciReport.requiredChecksPassing, false);
    const lintCheck = ciReport.checks.find((c) => c.name === 'lint');
    assert.equal(lintCheck?.coveredByWaiver, undefined);
    const blockers = report.blockers as { gate: string }[];
    assert.ok(
      blockers.some((blocker) => blocker.gate === 'ci'),
      `expected a "ci" blocker, got: ${JSON.stringify(blockers)}`,
    );
  } finally {
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
});

test('collectPreMergeReadiness against a fake provider: a matching CODEOWNER resolves via the injected port, not a fresh live adapter (Codex review, PR #2429)', () => {
  // resolveEligibleCodeownerUserLogins's default fetchPermission
  // constructed its own createGithubProviderAdapter(owner, repo) instead
  // of reusing this collector's own injected port -- invisible to every
  // other fake-provider test in this file because none of them exercise a
  // changed file that actually matches a CODEOWNERS rule. Strips `gh` from
  // PATH so a live-adapter fallback resolves to getCollaboratorPermission's
  // own {outcome:'error'} catch-all (a spawn ENOENT has no HTTP status),
  // which resolveEligibleCodeownerUserLogins classifies as `unreadable`
  // (excluded, not rethrown -- so a bare doesNotThrow would not catch the
  // regression) -- assert codeownerEligibilityUnreadable stays false
  // instead, which only holds when the fixture's own 'write' permission was
  // actually read.
  const cwdRoot = mkdtempSync(join(tmpdir(), 'idd-pre-merge-fake-codeowner-'));
  const originalCwd = process.cwd();
  const originalPath = process.env.PATH;
  try {
    process.chdir(cwdRoot);
    process.env.PATH = '';

    const codeownersContent = Buffer.from('* @reviewer-user\n', 'utf8')
      .toString('base64')
      .replace(/=+$/, '');
    const port = createFakeProviderAdapter({
      changeRequestReadinessSnapshots: {
        42: {
          headSha: 'a'.repeat(40),
          baseRefName: 'main',
          url: 'https://github.com/o/r/pull/42',
          authorLogin: 'author-user',
          reviewDecision: null,
          statusCheckRollup: [],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          closingIssuesReferences: [],
        },
      },
      branchRules: { 'o/r/main': [] },
      branchProtection: { 'o/r/main': {} },
      reviewThreadsWithComments: { 42: [] },
      reviewsWithHeadCommitDate: {
        42: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
      },
      repositoryContentAtRef: {
        'o/r/.github/CODEOWNERS@main': { content: codeownersContent },
      },
      changedFiles: { 42: ['src/index.ts'] },
      collaboratorPermissions: {
        'reviewer-user': {
          outcome: 'found',
          permission: 'write',
          roleName: 'write',
        },
      },
    });

    const report = collectPreMergeReadiness(
      [
        '--pr',
        '42',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-08-01T00:00:00Z',
      ],
      () => port,
      // #2373: this test strips PATH to force a live-adapter `gh` spawn
      // to fail (for the CODEOWNER-permission assertion below); without
      // this stub, the default `loadTrustedIddConfig` would ALSO attempt
      // a real `gh` spawn for its own config read and throw before
      // reaching the assertion under test. No fixture cares about config
      // content here, so this always resolves to "absent, use defaults".
      () => null,
    );
    const reviewerStates = report.reviewerStates as {
      codeownerSelfApproval: { codeownerEligibilityUnreadable: boolean };
    };
    assert.equal(
      reviewerStates.codeownerSelfApproval.codeownerEligibilityUnreadable,
      false,
      'expected the fixture-provided write permission to resolve cleanly via the injected port',
    );
  } finally {
    if (originalPath === undefined) {
      delete process.env.PATH;
    } else {
      process.env.PATH = originalPath;
    }
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// #2373: collectPreMergeReadiness resolves every policy-driven gate from a
// TRUSTED ref, never the PR branch's own worktree copy of
// `.github/idd/config.json`. These four tests cover the issue's own
// acceptance criteria end to end, via the `loadTrustedConfig` seam
// (collectPreMergeReadiness's 3rd param) rather than a real `gh` process.
// ---------------------------------------------------------------------------

function buildMinimalFakePort(
  overrides: {
    baseRefName?: string;
    repositoryDefaultBranch?: string | null;
  } = {},
) {
  return createFakeProviderAdapter({
    changeRequestReadinessSnapshots: {
      42: {
        headSha: 'a'.repeat(40),
        baseRefName: overrides.baseRefName ?? 'main',
        url: 'https://github.com/o/r/pull/42',
        authorLogin: 'author-user',
        reviewDecision: null,
        statusCheckRollup: [],
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        closingIssuesReferences: [],
      },
    },
    branchRules: { 'o/r/main': [] },
    branchProtection: { 'o/r/main': {} },
    reviewThreadsWithComments: { 42: [] },
    reviewsWithHeadCommitDate: {
      42: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
    },
    repositoryDefaultBranch: overrides.repositoryDefaultBranch ?? 'main',
  });
}

function withSandboxCwd<T>(run: () => T): T {
  const cwdRoot = mkdtempSync(join(tmpdir(), 'idd-pre-merge-trusted-ref-'));
  const originalCwd = process.cwd();
  try {
    process.chdir(cwdRoot);
    return run();
  } finally {
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
}

test('collectPreMergeReadiness: a PR-branch-local .github/idd/config.json edit does not change developmentBranchTarget (or any other gate) -- only the injected trusted-ref config does', () => {
  withSandboxCwd(() => {
    const configDir = join(process.cwd(), '.github', 'idd');
    mkdirSync(configDir, { recursive: true });
    // Simulates the PR branch's own worktree copy, edited to widen its own
    // developmentBranch check against itself -- this must have zero effect.
    writeFileSync(
      join(configDir, 'config.json'),
      JSON.stringify({ developmentBranch: 'attacker-controlled-branch' }),
    );

    const port = buildMinimalFakePort();
    const report = collectPreMergeReadiness(
      [
        '--pr',
        '42',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-08-01T00:00:00Z',
      ],
      () => port,
      () => ({ developmentBranch: 'trusted-dev-branch' }),
    );

    const developmentBranchTarget = report.developmentBranchTarget as {
      status: string;
      branch?: string;
    };
    assert.equal(developmentBranchTarget.status, 'configured');
    assert.equal(developmentBranchTarget.branch, 'trusted-dev-branch');
  });
});

test('collectPreMergeReadiness: a confirmed 404 at the trusted ref falls back to documented defaults (developmentBranchTarget resolves to the live default branch)', () => {
  const port = buildMinimalFakePort({ repositoryDefaultBranch: 'main' });
  const report = collectPreMergeReadiness(
    [
      '--pr',
      '42',
      '--claimless',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    // null == the same "confirmed absent" outcome loadTrustedIddConfig
    // returns on a real 404.
    () => null,
  );
  const developmentBranchTarget = report.developmentBranchTarget as {
    status: string;
    branch?: string;
  };
  assert.equal(developmentBranchTarget.status, 'default');
  assert.equal(developmentBranchTarget.branch, 'main');
});

test('collectPreMergeReadiness: a non-404 trusted-ref fetch failure aborts the whole readiness collection instead of silently defaulting', () => {
  const port = buildMinimalFakePort();
  assert.throws(
    () =>
      collectPreMergeReadiness(
        [
          '--pr',
          '42',
          '--claimless',
          '--owner',
          'o',
          '--repo',
          'r',
          '--now',
          '2026-08-01T00:00:00Z',
        ],
        () => port,
        () => {
          throw new Error('transient Contents API failure');
        },
      ),
    /transient Contents API failure/,
  );
});

test('collectPreMergeReadiness: an empty baseRefName falls back to the repository live default branch as the trusted config ref', () => {
  const port = buildMinimalFakePort({
    baseRefName: '',
    repositoryDefaultBranch: 'trunk',
  });
  const seenRefs: string[] = [];
  collectPreMergeReadiness(
    [
      '--pr',
      '42',
      '--claimless',
      '--owner',
      'o',
      '--repo',
      'r',
      '--now',
      '2026-08-01T00:00:00Z',
    ],
    () => port,
    (_owner, _repo, ref) => {
      seenRefs.push(ref);
      return null;
    },
  );
  assert.deepEqual(seenRefs, ['trunk']);
});

// ---------------------------------------------------------------------------
// #2544: secondaryQuietWindow settled-buffer end-to-end wiring. Proves
// collectPreMergeReadiness's own secondary-bot and advisory-bot resolution
// (pre-merge-readiness.mts) actually reaches buildPreMergeReadinessSummary
// and computeSecondaryAdvisoryReviewSettlement (protocol-helpers.mts), not
// just the unit-level buildSecondaryQuietWindowStatus tests in
// tests/advisory-wait-policy.test.mts. #4467: the injected config leaves
// `advisoryBotLogins` unset, so the window covers the default advisory bots
// (CodeRabbit and Codex) as well as the explicit CodeRabbit secondary.
// ---------------------------------------------------------------------------

function runSecondaryQuietWindowFixture(
  comments: Array<{ body: string; createdAt: string; authorLogin: string }>,
  now: string,
  configOverrides: Record<string, unknown> = {},
): {
  elapsed: boolean;
  remainingMinutes: number | null;
  anchorAt: string;
  minutes: number;
  configuredMinutes: number;
} {
  const cwdRoot = mkdtempSync(
    join(tmpdir(), 'idd-pre-merge-secondary-quiet-window-'),
  );
  const originalCwd = process.cwd();
  // #4467: the window set reads the resolved `advisoryBotLogins`, whose
  // environment layer would otherwise override the injected config below.
  const originalAdvisoryBotLogins = process.env.IDD_ADVISORY_BOT_LOGINS;
  delete process.env.IDD_ADVISORY_BOT_LOGINS;
  try {
    process.chdir(cwdRoot);
    // #2373: fed via the injected loadTrustedConfig param below, not a
    // local .github/idd/config.json write -- collectPreMergeReadiness no
    // longer reads the PR worktree's own copy of this file.
    const trustedConfig = {
      advisoryWait: {
        secondaryBotLogin: 'coderabbitai[bot]',
        secondaryQuietWindow: 'PT1H',
      },
      ...configOverrides,
    };

    const port = createFakeProviderAdapter({
      changeRequestReadinessSnapshots: {
        42: {
          headSha: 'a'.repeat(40),
          baseRefName: 'main',
          url: 'https://github.com/o/r/pull/42',
          authorLogin: 'author-user',
          reviewDecision: null,
          statusCheckRollup: [],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          closingIssuesReferences: [],
        },
      },
      branchRules: { 'o/r/main': [] },
      branchProtection: { 'o/r/main': {} },
      reviewThreadsWithComments: { 42: [] },
      reviewsWithHeadCommitDate: {
        42: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
      },
      // kurone-kito/idd-skill#3253: the GitHub-observed anchor, mirroring
      // headCommittedAt above -- absent, this defaults to `''` and the
      // secondary-bot settlement cutoff has no valid anchor to compare
      // against, so a genuine review can never settle the quiet window
      // regardless of its timestamp.
      headObservedAtByChangeRequest: { 42: '2026-07-31T23:00:00Z' },
      changedFiles: { 42: [] },
      comments: {
        42: comments.map((entry, index) => ({
          id: index + 1,
          body: entry.body,
          createdAt: entry.createdAt,
          updatedAt: entry.createdAt,
          authorLogin: entry.authorLogin,
        })),
      },
    });

    const report = collectPreMergeReadiness(
      [
        '--pr',
        '42',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        now,
      ],
      () => port,
      () => trustedConfig,
    );
    return report.secondaryQuietWindow as {
      elapsed: boolean;
      remainingMinutes: number | null;
      anchorAt: string;
      minutes: number;
      configuredMinutes: number;
    };
  } finally {
    if (originalAdvisoryBotLogins === undefined) {
      delete process.env.IDD_ADVISORY_BOT_LOGINS;
    } else {
      process.env.IDD_ADVISORY_BOT_LOGINS = originalAdvisoryBotLogins;
    }
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
}

const QUIET_WINDOW_CODERABBIT_SUMMARY =
  '<!-- This is an auto-generated comment: summarize by coderabbit.ai -->\n' +
  '## Walkthrough\nSome walkthrough text.';
const QUIET_WINDOW_CODERABBIT_RATE_LIMIT =
  '<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->\n' +
  '> ## Review limit reached';
// #4467: a Codex review-status comment whose row for the fixture HEAD
// (`'a'.repeat(40)`) reads Completed -- Codex's recognized completion shape.
const QUIET_WINDOW_CODEX_COMPLETED =
  '<!-- codex-pull-request-review-summary -->\n\n' +
  '## Codex Review Summary\n\n' +
  '| Review | Status | Commit | Review trigger |\n' +
  '| --- | --- | --- | --- |\n' +
  `| 📝 **Code Review** | ✅ **Completed** | \`${'a'.repeat(7)}\` | PR opened |\n`;
const QUIET_WINDOW_CODEX_RATE_LIMIT =
  '## Review limit reached\n\nRate limited for this HEAD.';

// #4467: before the window covered every non-primary advisory bot, this
// CodeRabbit review alone started the #2544 settled buffer. Codex is now in
// the window set and has not posted, so the full configured window applies.
test('collectPreMergeReadiness: secondaryQuietWindow keeps the full window when only CodeRabbit has posted a genuine review for HEAD, because Codex is still pending (#4467)', () => {
  const status = runSecondaryQuietWindowFixture(
    [
      {
        body: QUIET_WINDOW_CODERABBIT_SUMMARY,
        createdAt: '2026-07-31T23:02:00Z',
        authorLogin: 'coderabbitai[bot]',
      },
    ],
    // 5 minutes after the review -- exactly the #2544 settled buffer, but
    // nowhere near the configured PT1H window.
    '2026-07-31T23:07:00Z',
  );
  assert.equal(status.elapsed, false);
  assert.equal(status.minutes, 60);
  assert.equal(status.anchorAt, '2026-07-31T23:02:00Z');
  assert.equal(status.remainingMinutes, 55);
});

test('collectPreMergeReadiness: secondaryQuietWindow settles quickly once CodeRabbit and Codex have both posted a genuine review for HEAD, anchored on the later one', () => {
  const status = runSecondaryQuietWindowFixture(
    [
      {
        body: QUIET_WINDOW_CODERABBIT_SUMMARY,
        createdAt: '2026-07-31T23:02:00Z',
        authorLogin: 'coderabbitai[bot]',
      },
      {
        body: QUIET_WINDOW_CODEX_COMPLETED,
        createdAt: '2026-07-31T23:03:00Z',
        authorLogin: 'chatgpt-codex-connector[bot]',
      },
    ],
    // 5 minutes after the later (Codex) review -- the #2544 settled buffer.
    '2026-07-31T23:08:00Z',
  );
  assert.equal(status.elapsed, true);
  assert.equal(status.minutes, 5);
  assert.equal(status.anchorAt, '2026-07-31T23:03:00Z');
});

// #4467: a configured `advisoryBotLogins` list replaces the default bots, so
// with only CodeRabbit listed its review alone starts the settled buffer.
test('collectPreMergeReadiness: secondaryQuietWindow uses a configured advisoryBotLogins list in place of the default bots (#4467)', () => {
  const status = runSecondaryQuietWindowFixture(
    [
      {
        body: QUIET_WINDOW_CODERABBIT_SUMMARY,
        createdAt: '2026-07-31T23:02:00Z',
        authorLogin: 'coderabbitai[bot]',
      },
    ],
    '2026-07-31T23:07:00Z',
    { advisoryBotLogins: ['coderabbitai[bot]'] },
  );
  assert.equal(status.elapsed, true);
  assert.equal(status.minutes, 5);
  assert.equal(status.configuredMinutes, 60);
  assert.equal(status.anchorAt, '2026-07-31T23:02:00Z');
});

// #2547: a rate-limit notice for the current HEAD is a definitive decline,
// not "still might be mid-review". #4467: the decline completes the wait only
// once every window bot has declined; while Codex is pending, CodeRabbit's
// decline alone keeps the full window (`remainingMinutes: 56`).
test('collectPreMergeReadiness: secondaryQuietWindow keeps the full window when only CodeRabbit has posted a rate-limit notice for HEAD, because Codex is still pending (#4467)', () => {
  const status = runSecondaryQuietWindowFixture(
    [
      {
        body: QUIET_WINDOW_CODERABBIT_RATE_LIMIT,
        createdAt: '2026-07-31T23:02:00Z',
        authorLogin: 'coderabbitai[bot]',
      },
    ],
    '2026-07-31T23:06:00Z',
  );
  assert.equal(status.elapsed, false);
  assert.equal(status.anchorAt, '2026-07-31T23:02:00Z');
  assert.equal(status.remainingMinutes, 56);
});

test('collectPreMergeReadiness: secondaryQuietWindow skips the wait entirely once CodeRabbit and Codex have both posted a rate-limit notice for HEAD (#2547 decline, not #2335 mid-review)', () => {
  const status = runSecondaryQuietWindowFixture(
    [
      {
        body: QUIET_WINDOW_CODERABBIT_RATE_LIMIT,
        createdAt: '2026-07-31T23:02:00Z',
        authorLogin: 'coderabbitai[bot]',
      },
      {
        body: QUIET_WINDOW_CODEX_RATE_LIMIT,
        createdAt: '2026-07-31T23:03:00Z',
        authorLogin: 'chatgpt-codex-connector[bot]',
      },
    ],
    '2026-07-31T23:06:00Z',
  );
  assert.equal(status.elapsed, true);
  assert.equal(status.anchorAt, 'declined');
  assert.equal(status.remainingMinutes, 0);
});

test('collectPreMergeReadiness: secondaryQuietWindow still blocks for the full window when CodeRabbit has said nothing, even though other PR activity exists', () => {
  const status = runSecondaryQuietWindowFixture(
    [
      {
        body: 'looks good to me',
        createdAt: '2026-07-31T23:02:00Z',
        authorLogin: 'human-reviewer',
      },
    ],
    '2026-07-31T23:06:00Z',
  );
  assert.equal(status.elapsed, false);
  assert.equal(status.remainingMinutes, 56);
});

// ---------------------------------------------------------------------------
// kurone-kito/idd-skill#2911: stale-self-waiver merge blocker, exercised
// through the REAL collector I/O path (comment scan -> bounded
// getWorkflowRun lookups -> verifySelfReferentialBootstrapWaiverRun ->
// buildPreMergeReadinessSummary), per the issue's own acceptance criterion
// ("verified by a test using the fake provider adapter"). The pure
// correlation/dedup/claim-anchor logic itself is covered directly in
// tests/pre-merge-readiness.test.mts; these tests instead pin that the
// collector's own comment-scan + getWorkflowRun wiring produces the inputs
// that logic expects, and that a forged/unresolvable run citation is never
// trusted.
// ---------------------------------------------------------------------------

const SELF_WAIVER_PR_HEAD_SHA = 'a'.repeat(40);

function selfWaiverFakeProviderConfig(overrides: Record<string, unknown> = {}) {
  return {
    ciGate: {
      externalCheckWaivers: { mode: 'maintainer-authorized' },
      externalChecks: {
        waivable: [
          {
            selector: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
            matchMode: 'exact',
          },
        ],
      },
    },
    ...overrides,
  };
}

function selfWaiverMarkerCollectionComment(payload: {
  id: number;
  expiresAt: string;
  runId: string;
  createdAt: string;
}) {
  return {
    id: payload.id,
    body: renderExternalCheckWaiverComment({
      agentId: 'idd-advisory-convergence-self-waiver',
      claimId: 'none',
      headSha: SELF_WAIVER_PR_HEAD_SHA,
      checkSelector: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
      expiresAt: payload.expiresAt,
      runId: payload.runId,
    }),
    createdAt: payload.createdAt,
    updatedAt: payload.createdAt,
    authorLogin: 'github-actions[bot]',
    // #3246: unedited by construction -- this fixture models a
    // freshly-posted marker, never a rewritten one.
    lastEditedAt: null,
  };
}

function runSelfWaiverCollection(
  fixtureOverrides: {
    workflowRuns?: Record<string, unknown>;
    changedFiles?: Record<number, string[]>;
    comments?: Record<number, unknown[]>;
    // kurone-kito/idd-skill#2919: replaces the default single-entry
    // `statusCheckRollup` below wholesale when provided, so a test can
    // exercise the collector's own `workflowPath` enrichment (which needs
    // each entry's `detailsUrl` to resolve a run id) or a decoy second
    // producer sharing name/type/workflowName.
    statusCheckRollup?: unknown[];
    // kurone-kito/idd-skill#2926: explicit override for
    // `FakeProviderFixture.checkRunWorkflowPaths` (keyed by
    // `${owner}/${repo}/${headSha}/${checkName}`), for a test that needs
    // `checkSuite.workflowRun` to DISAGREE with what `workflowRuns` +
    // `detailsUrl`-parsing alone would derive -- see that fixture field's
    // own doc comment. Omitted by every test that predates #2926, which
    // keeps relying on the fake's derived default (byte-for-byte the old
    // `detailsUrl`-parsing outcome).
    checkRunWorkflowPaths?: Record<
      string,
      // kurone-kito/idd-skill#3256: `event` added alongside `workflowPath`
      // -- see `ProviderCheckRunWorkflowPath`'s own doc comment
      // (provider-port.mts).
      {
        detailsUrl: string;
        workflowPath: string | null;
        event: string | null;
      }[]
    >;
  },
  configOverrides: Record<string, unknown> = {},
) {
  const cwdRoot = mkdtempSync(
    join(tmpdir(), 'idd-pre-merge-fake-self-waiver-'),
  );
  const originalCwd = process.cwd();
  try {
    process.chdir(cwdRoot);
    const port = createFakeProviderAdapter({
      changeRequestReadinessSnapshots: {
        42: {
          headSha: SELF_WAIVER_PR_HEAD_SHA,
          baseRefName: 'main',
          url: 'https://github.com/o/r/pull/42',
          authorLogin: 'author-user',
          reviewDecision: null,
          statusCheckRollup: fixtureOverrides.statusCheckRollup ?? [
            {
              __typename: 'CheckRun',
              name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
              status: 'COMPLETED',
              conclusion: 'SUCCESS',
              completedAt: '2026-08-01T00:00:00Z',
              // kurone-kito/idd-skill#2911 (Codex review, PR #2915, P1):
              // the REAL workflow display name
              // (`.github/workflows/idd-advisory-convergence.yml`'s own
              // `name:` field) -- matches the same literal
              // `tests/advisory-wait.test.mts`/`tests/pre-merge-readiness.test.mts`
              // already use, not the check-name selector, which is a
              // different string. `buildPreMergeReadinessSummary`'s own
              // `staleSelfWaiver` computation now filters on this exact
              // value.
              workflowName: 'IDD advisory-convergence gate',
              // kurone-kito/idd-skill#2919 (round 4 -- CodeRabbit review on
              // PR #2921): no `detailsUrl` by default, so zero run ids are
              // parseable and the whole check name stays on the genuinely
              // PERMISSIVE zero-parseable-run-id path -- real pre-#2919
              // behavior, exactly like every test in this file that
              // predates #2919. A `detailsUrl` with no matching
              // `workflowRuns` entry would instead exercise the ROUND-2
              // identity-unresolved (fail-closed to `unknown`) path, which
              // is a materially different outcome this default fixture
              // must not silently opt every pre-existing test into. A test
              // that wants real enrichment (or the identity-unresolved
              // path specifically) supplies its own `statusCheckRollup`
              // override with a `detailsUrl` (and, for real enrichment, a
              // matching `workflowRuns` entry).
            },
          ],
          mergeable: 'MERGEABLE',
          mergeStateStatus: 'CLEAN',
          closingIssuesReferences: [],
        },
      },
      branchRules: {
        'o/r/main': [
          {
            type: 'required_status_checks',
            parameters: {
              required_status_checks: [
                { context: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR },
              ],
            },
          },
        ],
      },
      branchProtection: { 'o/r/main': {} },
      reviewThreadsWithComments: { 42: [] },
      reviewsWithHeadCommitDate: {
        42: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
      },
      comments: { 42: [], ...fixtureOverrides.comments },
      changedFiles: { 42: [], ...fixtureOverrides.changedFiles },
      workflowRuns: fixtureOverrides.workflowRuns ?? {},
      checkRunWorkflowPaths: fixtureOverrides.checkRunWorkflowPaths,
    } as never);

    return collectPreMergeReadiness(
      [
        '--pr',
        '42',
        '--claimless',
        '--owner',
        'o',
        '--repo',
        'r',
        '--now',
        '2026-08-01T00:10:00Z',
      ],
      () => port,
      () => selfWaiverFakeProviderConfig(configOverrides) as never,
    );
  } finally {
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
}

test('collectPreMergeReadiness against a fake provider: a genuine, run-verified expired self-referential marker blocks a currently-passing idd-advisory-convergence check', () => {
  const report = runSelfWaiverCollection({
    comments: {
      42: [
        selfWaiverMarkerCollectionComment({
          id: 1,
          expiresAt: '2026-08-01T00:05:00Z',
          runId: '999',
          createdAt: '2026-07-31T23:00:00Z',
        }),
      ],
    },
    changedFiles: { 42: ['.github/idd/config.json'] },
    workflowRuns: {
      'o/r/999': {
        path: '.github/workflows/idd-advisory-convergence.yml',
        head_sha: SELF_WAIVER_PR_HEAD_SHA,
        head_repository: { full_name: 'o/r' },
        event: 'pull_request_target',
      },
    },
  });
  const staleSelfWaiver = report.staleSelfWaiver as { stale: boolean };
  assert.equal(staleSelfWaiver.stale, true);
  const blockers = report.blockers as { gate: string; detail: string }[];
  assert.ok(
    blockers.some(
      (blocker) =>
        blocker.gate === 'ci' &&
        /self-referential-bootstrap-auto/.test(blocker.detail),
    ),
    `expected a self-referential-bootstrap-auto "ci" blocker, got: ${JSON.stringify(blockers)}`,
  );
});

// kurone-kito/idd-skill#2919: end-to-end wiring check for the collector's
// own `workflowPath` enrichment (`detailsUrl` -> `parseRunIdFromUrl` ->
// `port.getWorkflowRun` -> `CheckPayload.workflowPath`) -- a regression
// guard confirming enrichment reaching a REAL, correctly-resolved path
// does not change the pre-#2919 outcome above.
test('collectPreMergeReadiness against a fake provider: #2919 workflowPath enrichment resolving the REAL checker path does not change the expired-marker blocker (regression guard)', () => {
  const report = runSelfWaiverCollection({
    comments: {
      42: [
        selfWaiverMarkerCollectionComment({
          id: 1,
          expiresAt: '2026-08-01T00:05:00Z',
          runId: '999',
          createdAt: '2026-07-31T23:00:00Z',
        }),
      ],
    },
    changedFiles: { 42: ['.github/idd/config.json'] },
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/500/job/1',
      },
    ],
    workflowRuns: {
      'o/r/999': {
        path: '.github/workflows/idd-advisory-convergence.yml',
        head_sha: SELF_WAIVER_PR_HEAD_SHA,
        head_repository: { full_name: 'o/r' },
        event: 'pull_request_target',
      },
      'o/r/500': {
        path: '.github/workflows/idd-advisory-convergence.yml',
        // kurone-kito/idd-skill#3256: populated so the PRIMARY
        // required-check gate's own `listCheckRunWorkflowPaths`
        // resolution (independent of this test's self-waiver-marker
        // concern) resolves cleanly rather than failing this check name
        // closed before workflowPath enrichment ever runs.
        event: 'pull_request_target',
      },
    },
  });
  const staleSelfWaiver = report.staleSelfWaiver as { stale: boolean };
  assert.equal(staleSelfWaiver.stale, true);
});

// kurone-kito/idd-skill#2919 (this issue's own motivating vulnerability,
// exercised through the REAL collector wiring rather than a direct
// `buildPreMergeReadinessSummary` call): the live `idd-advisory-convergence`
// check-run resolves to a DIFFERENT workflow FILE than the real checker,
// despite sharing its display name -- it must be excluded as a candidate,
// so the otherwise-genuine expired marker never gets a real checker
// instance to evaluate against.
test('collectPreMergeReadiness against a fake provider: #2919 a checker check-run resolved to a DIFFERENT workflow file is excluded, closing the display-name-collision gap', () => {
  const report = runSelfWaiverCollection({
    comments: {
      42: [
        selfWaiverMarkerCollectionComment({
          id: 1,
          expiresAt: '2026-08-01T00:05:00Z',
          runId: '999',
          createdAt: '2026-07-31T23:00:00Z',
        }),
      ],
    },
    changedFiles: { 42: ['.github/idd/config.json'] },
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/500/job/1',
      },
    ],
    workflowRuns: {
      'o/r/999': {
        path: '.github/workflows/idd-advisory-convergence.yml',
        head_sha: SELF_WAIVER_PR_HEAD_SHA,
        head_repository: { full_name: 'o/r' },
        event: 'pull_request_target',
      },
      'o/r/500': {
        path: '.github/workflows/some-other-workflow.yml',
        // kurone-kito/idd-skill#3256: populated so the decoy resolves its
        // real (different) path cleanly rather than the whole check name
        // failing closed on a missing `event` before that resolution
        // (and this test's own display-name-collision exclusion) ever
        // runs -- an unresolved workflowPath is PERMISSIVE for the
        // self-waiver candidate filter (see
        // `selfConvergenceProducerCandidates` in protocol-helpers.mts),
        // which would wrongly readmit this decoy instead of excluding it.
        event: 'pull_request_target',
      },
    },
  });
  const staleSelfWaiver = report.staleSelfWaiver as { stale: boolean };
  assert.equal(staleSelfWaiver.stale, false);
});

// kurone-kito/idd-skill#2919 (round 2 -- E10 critique finding against a
// prior cap+excess-sentinel design): a check name that organically
// accumulates more distinct run ids than any lookup budget -- plausible
// under this repo's own `fully_autonomous_merge` +
// `rerun-advisory-convergence.mjs` automation across a long E-phase
// review-fix cycle, not only an adversarial scenario -- must never be
// PERMANENTLY stuck once its early failure is genuinely superseded by
// later reruns of the SAME real workflow file. 11 distinct run ids, all
// resolving to the SAME real path: the oldest is the checker's own
// original FAILURE, every later one a genuine SUCCESS rerun. All 11 sit
// comfortably under the new (DoS-only) lookup ceiling, so every run id
// resolves cleanly; `groupChecksByProducer` places them all in ONE
// producer group (same name/type/workflowName/workflowPath), whose
// dedup-selected "latest" instance is the newest SUCCESS -- the older
// FAILURE becomes a discarded (not blocking) sibling instead of its own
// permanent, unmergeable group.
test('collectPreMergeReadiness against a fake provider: #2919 a legitimate large rerun sequence of the SAME real workflow file resolves cleanly and never permanently blocks (round 2 fix)', () => {
  const RUN_COUNT = 11;
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  // `parseRunIdFromUrl` (rerun-advisory-convergence.mts) requires a
  // canonical numeric run id (`\d+`) -- these must be real digit strings,
  // not an alphanumeric stand-in, or the collector's own run-id
  // extraction silently no-ops and this test would exercise nothing.
  const runId = (i: number) => String(90001 + i);
  const statusCheckRollup = Array.from({ length: RUN_COUNT }, (_, i) => {
    const isOldest = i === 0;
    return {
      __typename: 'CheckRun',
      name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
      status: 'COMPLETED',
      // The oldest instance is the checker's own original FAILURE; every
      // later instance is a genuine same-file rerun that SUCCEEDED.
      conclusion: isOldest ? 'FAILURE' : 'SUCCESS',
      completedAt: `2026-08-01T00:${String(i).padStart(2, '0')}:00Z`,
      workflowName: 'IDD advisory-convergence gate',
      detailsUrl: `https://github.com/o/r/actions/runs/${runId(i)}/job/1`,
    };
  });
  const workflowRuns: Record<string, unknown> = {};
  for (let i = 0; i < RUN_COUNT; i++) {
    // kurone-kito/idd-skill#3256: `event` populated so this run-id
    // resolution test's own outcome is unaffected by the separate
    // triggering-event gate -- every rerun here is a genuine
    // `pull_request_target` instance of the same real file.
    workflowRuns[`o/r/${runId(i)}`] = {
      path: REAL_PATH,
      event: 'pull_request_target',
    };
  }
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup,
    workflowRuns,
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    identityUnresolvedRequiredCheckNames: string[];
    discardedNonPassingRequiredChecks: { discardedState: string }[];
  };
  assert.equal(
    ciReport.status,
    'success',
    `expected the superseded early FAILURE to dedupe away under its own real workflow file's later reruns, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, true);
  assert.deepEqual(ciReport.identityUnresolvedRequiredCheckNames, []);
  assert.equal(ciReport.discardedNonPassingRequiredChecks.length, 1);
  assert.equal(
    ciReport.discardedNonPassingRequiredChecks[0]?.discardedState,
    'FAILURE',
  );
});

// kurone-kito/idd-skill#2919 (regression guard for the ORIGINAL motivating
// vulnerability, round 2 redesign): a decoy workflow file sharing the
// checker's display name must still never mask the real workflow file's
// own FAILURE, even now that the cap/excess-sentinel machinery is gone.
// Both instances resolve cleanly to DIFFERENT real paths, so
// `groupChecksByProducer` keeps them in separate producer groups --
// `classifyCiChecks` fails closed the moment ANY deduped group reports a
// failure state, regardless of how many OTHER groups for the same check
// name are passing (see `classifyCiChecks`'s own `failed` filter).
test('collectPreMergeReadiness against a fake provider: #2919 a decoy workflow file never masks the real workflow file FAILURE when both resolve cleanly', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const DECOY_PATH = '.github/workflows/some-other-workflow.yml';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/80001/job/1',
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/80002/job/1',
      },
    ],
    workflowRuns: {
      // kurone-kito/idd-skill#3256: `event` populated on both so this
      // #2919 decoy-file test's own outcome is unaffected by the separate
      // triggering-event gate.
      'o/r/80001': { path: REAL_PATH, event: 'pull_request_target' },
      'o/r/80002': { path: DECOY_PATH, event: 'pull_request_target' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
  };
  assert.equal(
    ciReport.status,
    'failed',
    `expected the real workflow file's own FAILURE to stay its own group and keep the gate failed despite the decoy's SUCCESS, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
});

// kurone-kito/idd-skill#2919 (round 2 -- Codex review on PR #2921): a
// resolution failure on ANY live instance of this check name must no
// longer fall back to a PERMISSIVE pass through the old name-only dedup
// key -- that permissive fallback is exactly what let a genuinely
// different decoy workflow file's SUCCESS merge with the real workflow's
// FAILURE at the primary required-check gate under a transient failure
// (the finding this test used to assert as correct). Two same-name
// instances: an older FAILURE (whose own run WOULD resolve cleanly) and
// a newer SUCCESS whose run lookup is deliberately unresolvable (no
// matching `workflowRuns` fixture, so the fake provider throws). Both
// stay grouped together by the unchanged `(name, type, workflowName)` key
// (workflowPath stays absent on both, so `discardedNonPassingRequiredChecks`
// still surfaces the same divergence evidence as before) -- but `status`
// itself is now explicitly downgraded to `'unknown'` rather than reported
// `'success'`, and the blocker names the identity-unresolved cause.
test('collectPreMergeReadiness against a fake provider: #2919 an unresolvable run id makes the whole check name identity-unresolved, never a permissive pass (round 2 fix)', () => {
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/70001/job/1',
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/70002/job/1',
      },
    ],
    workflowRuns: {
      'o/r/70001': { path: '.github/workflows/idd-advisory-convergence.yml' },
      // Deliberately no 'o/r/70002' fixture -- its lookup throws.
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    identityUnresolvedRequiredCheckNames: string[];
    discardedNonPassingRequiredChecks: { discardedState: string }[];
  };
  assert.equal(
    ciReport.status,
    'unknown',
    `expected an unresolvable lookup to downgrade to identity-unresolved rather than a permissive pass, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  assert.deepEqual(ciReport.identityUnresolvedRequiredCheckNames, [
    DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  ]);
  assert.equal(ciReport.discardedNonPassingRequiredChecks.length, 1);
  assert.equal(
    ciReport.discardedNonPassingRequiredChecks[0]?.discardedState,
    'FAILURE',
  );
  const blockers = report.blockers as { gate: string; detail: string }[];
  assert.ok(
    blockers.some(
      (blocker) =>
        blocker.gate === 'ci' &&
        /unresolved workflow-file producer identity/.test(blocker.detail),
    ),
    `expected a "ci" blocker naming the identity-unresolved cause, got: ${JSON.stringify(blockers)}`,
  );
});

// kurone-kito/idd-skill#2919 (round 2 -- Copilot review on PR #2921): a
// MIXED check name -- at least one live instance has a parseable
// `detailsUrl`, at least one other doesn't -- must NOT get the same
// permissive pass a fully-unparseable check name gets. The parseable
// instance DOES have resolvable identity evidence; silently treating the
// whole name as "no evidence" could mask a genuine decoy hiding behind
// one malformed `detailsUrl`. Both instances still dedupe together via
// the unchanged name-only key (workflowPath stays absent on both), but
// `status` downgrades to `'unknown'` exactly like a genuine lookup
// failure, since the check name's producer identity could not be fully
// verified.
test('collectPreMergeReadiness against a fake provider: #2919 a mixed parseable/unparseable detailsUrl within one check name is identity-unresolved, not permissive (round 2 fix)', () => {
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/70003/job/1',
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        // Malformed/missing run id -- `parseRunIdFromUrl` returns null.
        detailsUrl: 'https://github.com/o/r/actions/runs/not-a-number/job/1',
      },
    ],
    workflowRuns: {
      'o/r/70003': { path: '.github/workflows/idd-advisory-convergence.yml' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    identityUnresolvedRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'unknown',
    `expected a mixed parseable/unparseable detailsUrl to downgrade to identity-unresolved, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  assert.deepEqual(ciReport.identityUnresolvedRequiredCheckNames, [
    DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  ]);
});

// kurone-kito/idd-skill#2919 (round 5 -- E10 critique finding: this branch
// of the collector's enrichment had no dedicated test): a check name
// whose live instances cite MORE distinct run ids than the collector's
// own lookup ceiling (50) is identity-unresolved -- even though every
// individual run id WOULD have resolved cleanly if attempted (each has a
// matching `workflowRuns` fixture entry), proving this is specifically
// the budget-exceeded branch, not a resolution failure.
test('collectPreMergeReadiness against a fake provider: #2919 a run-id count exceeding the lookup ceiling is identity-unresolved, even though every individual run id would resolve cleanly', () => {
  const RUN_COUNT = 51;
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const runId = (i: number) => String(90101 + i);
  const statusCheckRollup = Array.from({ length: RUN_COUNT }, (_, i) => ({
    __typename: 'CheckRun',
    name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
    status: 'COMPLETED',
    conclusion: 'SUCCESS',
    completedAt: `2026-08-01T${String(Math.floor(i / 60)).padStart(2, '0')}:${String(i % 60).padStart(2, '0')}:00Z`,
    workflowName: 'IDD advisory-convergence gate',
    detailsUrl: `https://github.com/o/r/actions/runs/${runId(i)}/job/1`,
  }));
  const workflowRuns: Record<string, unknown> = {};
  for (let i = 0; i < RUN_COUNT; i++) {
    workflowRuns[`o/r/${runId(i)}`] = { path: REAL_PATH };
  }
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup,
    workflowRuns,
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    identityUnresolvedRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'unknown',
    `expected exceeding the lookup ceiling to downgrade to identity-unresolved, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  assert.deepEqual(ciReport.identityUnresolvedRequiredCheckNames, [
    DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  ]);
});

// kurone-kito/idd-skill#2919 (round 5 -- E10 critique finding): distinct
// from the already-tested "lookup throws" branch -- here `getWorkflowRun`
// resolves SUCCESSFULLY (no thrown error) but returns a falsy/empty
// `path`, which the collector must treat identically to a thrown lookup
// (identity-unresolved), not as a resolved-but-empty real path.
test('collectPreMergeReadiness against a fake provider: #2919 a resolved but empty workflow-run path is identity-unresolved, same as a thrown lookup', () => {
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/80101/job/1',
      },
    ],
    workflowRuns: {
      // Resolves without throwing, but `path` is empty -- distinct from
      // omitting the fixture entry entirely (which throws).
      'o/r/80101': { path: '' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    identityUnresolvedRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'unknown',
    `expected a resolved-but-empty path to downgrade to identity-unresolved, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  assert.deepEqual(ciReport.identityUnresolvedRequiredCheckNames, [
    DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  ]);
});

// ---------------------------------------------------------------------------
// kurone-kito/idd-skill#2926: `detailsUrl` is free text its own check-run's
// creator fully controls (confirmed via GitHub Staff response
// <https://github.com/orgs/community/discussions/24616#discussioncomment-3244677>
// -- see issue #2926's own verification comment for the full evidence), so
// pre-#2926 code trusting `getWorkflowRun` on a run id PARSED from it let a
// same-repository `pull_request`-triggered workflow's check-run cite an
// arbitrary real run id -- including the genuine checker's own -- and
// inherit that run's real path. These two tests exercise the fix:
// `workflowPath` now comes from `listCheckRunWorkflowPaths`'s
// `checkSuite.workflowRun` association instead, correlated back to each
// rollup entry by `detailsUrl` used ONLY as an opaque join key (never as a
// run-id source), with any correlation ambiguity failing the whole check
// name closed.
// ---------------------------------------------------------------------------

test('collectPreMergeReadiness against a fake provider: #2926 a forged check-run citing the SAME run id as the genuine checker (via a different job id) still resolves to its own real path through checkSuite.workflowRun, so the genuine FAILURE stays its own group and is never masked', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const ATTACKER_PATH = '.github/workflows/attacker-workflow.yml';
  const SHARED_RUN_ID = '600001';
  const genuineDetailsUrl = `https://github.com/o/r/actions/runs/${SHARED_RUN_ID}/job/1`;
  const forgedDetailsUrl = `https://github.com/o/r/actions/runs/${SHARED_RUN_ID}/job/2`;
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: genuineDetailsUrl,
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        // Both entries cite the SAME run id (only the job id differs) --
        // `workflowRuns` below would let the PRE-#2926 `getWorkflowRun`
        // path resolve BOTH to the SAME real path, deduping this forged
        // SUCCESS with the genuine FAILURE (the vulnerability #2926
        // closes). `checkRunWorkflowPaths` below is what a real
        // `checkSuite.workflowRun` lookup would report instead: each
        // check-run resolves to its OWN true owning workflow file,
        // regardless of what its `detailsUrl` claims.
        detailsUrl: forgedDetailsUrl,
      },
    ],
    workflowRuns: {
      [`o/r/${SHARED_RUN_ID}`]: { path: REAL_PATH },
    },
    checkRunWorkflowPaths: {
      [`o/r/${SELF_WAIVER_PR_HEAD_SHA}/${DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR}`]:
        [
          // kurone-kito/idd-skill#3256: `event` populated on both so this
          // #2926 forgery-defense test keeps its pre-#3256 outcome -- an
          // unresolved event would otherwise fail the whole check name
          // closed BEFORE the workflowPath-based group split below ever
          // runs, masking the genuine FAILURE this test exists to keep
          // visible.
          {
            detailsUrl: genuineDetailsUrl,
            workflowPath: REAL_PATH,
            event: 'pull_request_target',
          },
          {
            detailsUrl: forgedDetailsUrl,
            workflowPath: ATTACKER_PATH,
            event: 'pull_request_target',
          },
        ],
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
  };
  assert.equal(
    ciReport.status,
    'failed',
    `expected checkSuite.workflowRun's own resolution to separate the two check-runs into different groups, keeping the genuine FAILURE visible, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
});

test('collectPreMergeReadiness against a fake provider: #2926 a forged check-run that copies the genuine check-runs own detailsUrl verbatim is identity-unresolved, not silently merged into one instance', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const sharedDetailsUrl = 'https://github.com/o/r/actions/runs/600002/job/1';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: sharedDetailsUrl,
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        // Verbatim copy of the genuine instance's own detailsUrl -- the
        // most literal form of the citation forgery #2926 documents.
        detailsUrl: sharedDetailsUrl,
      },
    ],
    workflowRuns: {
      'o/r/600002': { path: REAL_PATH },
    },
    checkRunWorkflowPaths: {
      [`o/r/${SELF_WAIVER_PR_HEAD_SHA}/${DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR}`]:
        [
          // Two genuinely distinct check-run nodes (GraphQL still returns
          // one node per check-run, regardless of a shared `detailsUrl`
          // string) -- an ambiguous, unresolvable-to-one-instance join.
          // kurone-kito/idd-skill#3256: `event` populated on both -- this
          // test's identity-unresolved outcome must come from the
          // duplicate-`detailsUrl` guard alone, not incidentally from a
          // missing `event`.
          {
            detailsUrl: sharedDetailsUrl,
            workflowPath: REAL_PATH,
            event: 'pull_request_target',
          },
          {
            detailsUrl: sharedDetailsUrl,
            workflowPath: REAL_PATH,
            event: 'pull_request_target',
          },
        ],
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    identityUnresolvedRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'unknown',
    `expected a duplicate detailsUrl to fail the whole check name closed rather than silently joining to one instance, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  assert.deepEqual(ciReport.identityUnresolvedRequiredCheckNames, [
    DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  ]);
});

// ---------------------------------------------------------------------------
// kurone-kito/idd-skill#3256 (#2764 Phase 2): the required
// `idd-advisory-convergence` check no longer trusts a passing instance
// triggered by anything other than `pull_request_target` -- a
// same-repository PR can still reintroduce a `pull_request` trigger to its
// own copy of the workflow file, so a pass from THAT instance must never
// satisfy the check even though its producer identity (workflowPath)
// resolves perfectly cleanly.
// ---------------------------------------------------------------------------

test('collectPreMergeReadiness against a fake provider: #3256 the only passing idd-advisory-convergence instance comes from a pull_request-triggered run, so the required check does not report success', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91001/job/1',
      },
    ],
    workflowRuns: {
      'o/r/91001': { path: REAL_PATH, event: 'pull_request' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    nonTargetEventRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'unknown',
    `expected a pull_request-only pass to never satisfy the check, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  assert.deepEqual(ciReport.nonTargetEventRequiredCheckNames, [
    DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  ]);
  const blockers = report.blockers as { gate: string; detail: string }[];
  assert.ok(
    blockers.some(
      (blocker) =>
        blocker.gate === 'ci' &&
        /no `pull_request_target`-triggered pass/.test(blocker.detail),
    ),
    `expected a "ci" blocker naming the non-target-event cause, got: ${JSON.stringify(blockers)}`,
  );
});

test('collectPreMergeReadiness against a fake provider: #3256 a pull_request_target-triggered pass satisfies the required check', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91002/job/1',
      },
    ],
    workflowRuns: {
      'o/r/91002': { path: REAL_PATH, event: 'pull_request_target' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    nonTargetEventRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'success',
    `expected a genuine pull_request_target pass to satisfy the check, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, true);
  assert.deepEqual(ciReport.nonTargetEventRequiredCheckNames, []);
});

// kurone-kito/idd-skill#3256 (round 5 -- live Copilot review finding, PR
// #3425, rejected with primary-source evidence): a workflow_call-invoked
// instance of idd-advisory-convergence.yml resolves checkSuite.workflowRun
// to the CALLING run -- its own event and its own file path -- never a
// literal "workflow_call" event or the called file's own path. Confirmed
// live against this repository's own pnpm-boundary-node22-floor.yml
// invoking pnpm-boundary.yml via `uses:`: that check-run's own
// checkSuite.workflowRun reported
// {event: "pull_request", file: {path: ".../pnpm-boundary-node22-floor.yml"}},
// never a "workflow_call" event or pnpm-boundary.yml's own path. So a
// pull_request_target-triggered caller of idd-advisory-convergence.yml
// resolves event: 'pull_request_target' and this gate correctly accepts
// it, even though the resolved workflowPath here is an adopter's own
// wrapper file, not idd-advisory-convergence.yml itself -- workflowPath
// is purely a grouping key for this gate (and for #2919's own dedup), not
// an equality check against a specific expected path.
test('collectPreMergeReadiness against a fake provider: #3256 a workflow_call-invoked instance resolves to its caller run, so a pull_request_target caller satisfies the check', () => {
  const CALLER_PATH = '.github/workflows/adopter-wrapper.yml';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91012/job/1',
      },
    ],
    workflowRuns: {
      // Mirrors the real pnpm-boundary-node22-floor.yml -> pnpm-boundary.yml
      // shape: the resolved path is the CALLER's own file, and the event
      // is the caller's own triggering event -- never "workflow_call".
      'o/r/91012': { path: CALLER_PATH, event: 'pull_request_target' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    nonTargetEventRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'success',
    `expected a pull_request_target-triggered workflow_call caller to satisfy the check, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, true);
  assert.deepEqual(ciReport.nonTargetEventRequiredCheckNames, []);
});

// kurone-kito/idd-skill#3256 (round 2 -- live Copilot review finding, PR
// #3425, High): an OLDER pull_request_target pass followed by a NEWER
// pull_request pass from the SAME real workflow file. classifyCiChecks
// dedupes the two same-producer instances down to the NEWER one before
// ever classifying pass/fail, so the older qualifying pass never actually
// backs the reported verdict -- an earlier revision of the gating logic
// found the older instance and stayed permissive, letting the
// dedup-selected NEWER, non-qualifying pass silently satisfy the check.
test('collectPreMergeReadiness against a fake provider: #3256 an older pull_request_target pass followed by a newer, dedup-selected pull_request pass from the SAME file never satisfies the check', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91008/job/1',
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        // Later than the pull_request_target pass -- a PR that
        // reintroduced the pull_request trigger pushed again afterward,
        // and that later run also happened to pass.
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91009/job/1',
      },
    ],
    workflowRuns: {
      'o/r/91008': { path: REAL_PATH, event: 'pull_request_target' },
      'o/r/91009': { path: REAL_PATH, event: 'pull_request' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    nonTargetEventRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'unknown',
    `expected the dedup-selected NEWER, non-qualifying pass to never satisfy the check despite the older qualifying pass, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  assert.deepEqual(ciReport.nonTargetEventRequiredCheckNames, [
    DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  ]);
});

// kurone-kito/idd-skill#3256 (round 2 -- live Copilot review finding, PR
// #3425, Medium): a genuinely qualifying pull_request_target pass from the
// REAL checker file must never be invalidated by an UNRELATED,
// same-display-name decoy workflow file's own non-qualifying pass -- the
// two are separate producers (#2919's own motivating scenario), and
// classifyCiChecks already treats two independent, both-passing producers
// as an all-passing rollup regardless of the decoy's own event. An earlier
// revision of the fix for the round-1 finding above flagged the whole
// check name whenever ANY group's own selected representative was
// non-qualifying, which wrongly caught this decoy case too.
test('collectPreMergeReadiness against a fake provider: #3256 an unrelated decoy workflow file pass never invalidates a genuinely qualifying pull_request_target pass from the real file', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const DECOY_PATH = '.github/workflows/some-other-workflow.yml';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91010/job/1',
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91011/job/1',
      },
    ],
    workflowRuns: {
      'o/r/91010': { path: REAL_PATH, event: 'pull_request_target' },
      // A completely different file, triggered by pull_request -- not the
      // same-file reintroduced-trigger scenario above.
      'o/r/91011': { path: DECOY_PATH, event: 'pull_request' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    nonTargetEventRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'success',
    `expected the unrelated decoy's own non-qualifying pass to never invalidate the real file's qualifying pull_request_target pass, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, true);
  assert.deepEqual(ciReport.nonTargetEventRequiredCheckNames, []);
});

test('collectPreMergeReadiness against a fake provider: #3256 a pull_request_target pass alongside a same-named, same-file pull_request FAILURE still fails when the FAILURE is dedup-selected as latest', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91003/job/1',
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        // Later than the pull_request_target pass -- a PR that reintroduced
        // the pull_request trigger pushed a fixup that still failed.
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91004/job/1',
      },
    ],
    workflowRuns: {
      // Same real file for both -- the documented "legitimate same-file
      // case": groupChecksByProducer still dedupes them together.
      'o/r/91003': { path: REAL_PATH, event: 'pull_request_target' },
      'o/r/91004': { path: REAL_PATH, event: 'pull_request' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    nonTargetEventRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'failed',
    `expected the later same-file FAILURE to win the dedup and surface directly, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  // The non-target-event downgrade never fires here: `status` is already
  // 'failed' before either downgrade could narrow it, matching the
  // "an instance from any other event can still block" half of the
  // contract.
  assert.deepEqual(ciReport.nonTargetEventRequiredCheckNames, []);
});

test('collectPreMergeReadiness against a fake provider: #3256 a pull_request_target pass alongside a same-named, same-file pull_request FAILURE surfaces the discarded FAILURE as evidence when the pass is dedup-selected as latest', () => {
  const REAL_PATH = '.github/workflows/idd-advisory-convergence.yml';
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'FAILURE',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91005/job/1',
      },
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        // Later than the pull_request FAILURE -- the genuine
        // pull_request_target instance's own retry succeeded afterward.
        completedAt: '2026-08-01T00:05:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91006/job/1',
      },
    ],
    workflowRuns: {
      'o/r/91005': { path: REAL_PATH, event: 'pull_request' },
      'o/r/91006': { path: REAL_PATH, event: 'pull_request_target' },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    discardedNonPassingRequiredChecks: { discardedState: string }[];
  };
  // This tool's own `ci.status` reads 'success' here (the dedup-selected
  // latest instance IS a genuine pull_request_target pass, so the
  // non-target-event downgrade never fires) -- the discarded FAILURE
  // sibling is still surfaced as evidence (the pre-existing #1745
  // mechanism this issue leaves unchanged, not something #3256 closes),
  // and on a real Ruleset-protected branch GitHub's own required-check
  // gate independently blocks on that same-named FAILURE regardless of
  // what this tool reports (see this issue's own Background).
  assert.equal(ciReport.status, 'success');
  assert.equal(ciReport.requiredChecksPassing, true);
  assert.equal(ciReport.discardedNonPassingRequiredChecks.length, 1);
  assert.equal(
    ciReport.discardedNonPassingRequiredChecks[0]?.discardedState,
    'FAILURE',
  );
  // `report.ready` is `false` here, but only because this minimal
  // fixture never satisfies the UNRELATED review-currency/development-
  // branch-target/closing-set gates -- not because anything in this
  // file's own `ci`-gate evidence blocks it. On a branch WITHOUT a
  // Rulesets-level same-named-instance requirement, a fixture that DID
  // satisfy every other gate would report `ready: true` despite the
  // discarded FAILURE above -- the documented #1745 residual this test
  // does not attempt to close (out of #3256's own scope; #1745's own
  // mergeStateStatus/discardedNonPassingRequiredChecks blocker at
  // computePreMergeReadinessBlockers only fires when the live
  // `mergeStateStatus` itself already reads `BLOCKED`, which this
  // fixture's default `CLEAN` value does not exercise).
  assert.equal(report.ready, false);
  assert.ok(
    !(report.blockers as { gate: string }[]).some(
      (blocker) => blocker.gate === 'ci',
    ),
    `expected no "ci" blocker for this scenario, got: ${JSON.stringify(report.blockers)}`,
  );
});

test('collectPreMergeReadiness against a fake provider: #3256 an unresolvable triggering event makes the whole check name identity-unresolved, never a permissive pass', () => {
  const report = runSelfWaiverCollection({
    changedFiles: {},
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        completedAt: '2026-08-01T00:00:00Z',
        workflowName: 'IDD advisory-convergence gate',
        detailsUrl: 'https://github.com/o/r/actions/runs/91007/job/1',
      },
    ],
    workflowRuns: {
      // path resolves cleanly, but no `event` field at all -- distinct
      // from the non-target-event case above, where the event resolves to
      // a real, disqualifying value.
      'o/r/91007': {
        path: '.github/workflows/idd-advisory-convergence.yml',
      },
    },
  });
  const ciReport = report.ci as {
    status: string;
    requiredChecksPassing: boolean;
    identityUnresolvedRequiredCheckNames: string[];
    nonTargetEventRequiredCheckNames: string[];
  };
  assert.equal(
    ciReport.status,
    'unknown',
    `expected an unresolvable event to downgrade via the existing identity-unresolved path, got: ${JSON.stringify(ciReport)}`,
  );
  assert.equal(ciReport.requiredChecksPassing, false);
  assert.deepEqual(ciReport.identityUnresolvedRequiredCheckNames, [
    DEFAULT_ADVISORY_CONVERGENCE_CHECK_SELECTOR,
  ]);
  assert.deepEqual(ciReport.nonTargetEventRequiredCheckNames, []);
});

test('collectPreMergeReadiness against a fake provider: touchesSelfReferentialAllowlist false (this PR never touches the checker allowlist) suppresses the blocker even for an otherwise-verified expired marker -- closes the decisive round-15 forgery/DoS finding', () => {
  const report = runSelfWaiverCollection({
    comments: {
      42: [
        selfWaiverMarkerCollectionComment({
          id: 1,
          expiresAt: '2026-08-01T00:05:00Z',
          runId: '999',
          createdAt: '2026-07-31T23:00:00Z',
        }),
      ],
    },
    // No changedFiles entry for PR 42 -- it never touches the checker
    // allowlist, so the blocker must never fire regardless of what the
    // (here, genuinely run-verified) marker says.
    changedFiles: {},
    workflowRuns: {
      'o/r/999': {
        path: '.github/workflows/idd-advisory-convergence.yml',
        head_sha: SELF_WAIVER_PR_HEAD_SHA,
        head_repository: { full_name: 'o/r' },
        event: 'pull_request_target',
      },
    },
  });
  const staleSelfWaiver = report.staleSelfWaiver as { stale: boolean };
  assert.equal(staleSelfWaiver.stale, false);
});

test('collectPreMergeReadiness against a fake provider: a forged marker citing a real run with the wrong event/path/head/repository is never trusted, no blocker', () => {
  const genuineRun = {
    path: '.github/workflows/idd-advisory-convergence.yml',
    head_sha: SELF_WAIVER_PR_HEAD_SHA,
    head_repository: { full_name: 'o/r' },
    event: 'pull_request_target',
  };
  const forgedVariants: Record<string, unknown>[] = [
    { ...genuineRun, event: 'pull_request' },
    { ...genuineRun, path: '.github/workflows/some-other-workflow.yml' },
    { ...genuineRun, head_sha: 'b'.repeat(40) },
    { ...genuineRun, head_repository: { full_name: 'attacker/fork' } },
  ];
  for (const [index, forgedRun] of forgedVariants.entries()) {
    const runId = String(1000 + index);
    const report = runSelfWaiverCollection({
      comments: {
        42: [
          selfWaiverMarkerCollectionComment({
            id: index + 1,
            expiresAt: '2026-08-01T00:05:00Z',
            runId,
            createdAt: '2026-07-31T23:00:00Z',
          }),
        ],
      },
      changedFiles: { 42: ['.github/idd/config.json'] },
      workflowRuns: { [`o/r/${runId}`]: forgedRun },
    });
    const staleSelfWaiver = report.staleSelfWaiver as { stale: boolean };
    assert.equal(
      staleSelfWaiver.stale,
      false,
      `forged variant ${index} (${JSON.stringify(forgedRun)}) must not trigger the blocker`,
    );
  }
});

test('collectPreMergeReadiness against a fake provider: a run-id citing a workflow run this repository has no record of (unresolvable lookup) is never trusted, no blocker', () => {
  const report = runSelfWaiverCollection({
    comments: {
      42: [
        selfWaiverMarkerCollectionComment({
          id: 1,
          expiresAt: '2026-08-01T00:05:00Z',
          runId: '404404',
          createdAt: '2026-07-31T23:00:00Z',
        }),
      ],
    },
    changedFiles: { 42: ['.github/idd/config.json'] },
    // No workflowRuns entry for 404404 -- the fake adapter throws, matching
    // the real GitHub adapter's own unresolvable-run behavior.
    workflowRuns: {},
  });
  const staleSelfWaiver = report.staleSelfWaiver as { stale: boolean };
  assert.equal(staleSelfWaiver.stale, false);
});

test('collectPreMergeReadiness against a fake provider (kurone-kito/idd-skill#2911, Codex review on PR #2915, P1): the bounded run-id lookup prioritizes the NEWEST marker candidates, so a flood of older decoys never crowds out the one marker that actually covers the passing check', () => {
  // 20 older decoy markers -- enough to fully exhaust the 20-candidate
  // lookup budget under the pre-fix earliest-first tie-break -- each
  // posted, and expiring, long before the check's own `completedAt`
  // (2026-08-01T00:00:00Z), so none of them could ever correlate with it
  // even if verified. No `workflowRuns` entry is provided for any decoy:
  // under the OLD earliest-first ordering these would be the ONLY
  // candidates ever looked up (all 20 slots spent here), so the 21st,
  // actually-relevant marker below would never even be looked up and this
  // test would observe `stale: false` -- the exact bug the finding
  // reports. Under the fix (newest-first), these decoys are the ones
  // excluded instead.
  const decoys = Array.from({ length: 20 }, (_, index) =>
    selfWaiverMarkerCollectionComment({
      id: index + 1,
      expiresAt: '2026-07-30T12:00:00Z',
      runId: String(1000 + index),
      createdAt: `2026-07-30T00:${String(index).padStart(2, '0')}:00Z`,
    }),
  );
  // The 21st, NEWEST marker -- genuinely covered the passing check at the
  // time it completed (its `expiresAt` is after `completedAt`), but has
  // since expired relative to `--now` (2026-08-01T00:10:00Z). This is the
  // one marker the bounded lookup must not drop.
  const target = selfWaiverMarkerCollectionComment({
    id: 21,
    expiresAt: '2026-08-01T00:05:00Z',
    runId: '999',
    createdAt: '2026-07-31T23:50:00Z',
  });
  const report = runSelfWaiverCollection({
    comments: { 42: [...decoys, target] },
    changedFiles: { 42: ['.github/idd/config.json'] },
    workflowRuns: {
      'o/r/999': {
        path: '.github/workflows/idd-advisory-convergence.yml',
        head_sha: SELF_WAIVER_PR_HEAD_SHA,
        head_repository: { full_name: 'o/r' },
        event: 'pull_request_target',
      },
      // Deliberately no entries for the 20 decoy run-ids (1000-1019): if
      // the bounded lookup ever selects one of them instead of the
      // target, the fake adapter throws and that decoy is simply
      // unverified -- it can never manufacture a false `stale: true` on
      // its own, keeping this test's only signal the target's own
      // inclusion/exclusion.
    },
  });
  const staleSelfWaiver = report.staleSelfWaiver as {
    stale: boolean;
    reason: string | null;
  };
  assert.equal(staleSelfWaiver.stale, true);
  assert.equal(staleSelfWaiver.reason, 'expired');
});

test('collectPreMergeReadiness against a fake provider (kurone-kito/idd-skill#2911, Copilot review on PR #2915): a run-id cited by more than one comment tracks the NEWEST createdAt among them, so a stale first occurrence can never push the candidate out of the bounded window on its own', () => {
  // The target run-id posts its marker TWICE (e.g. a retry within the
  // same run): once very early (would rank last under the pre-fix
  // "keep first occurrence" behavior) and once very late (would rank
  // first under the fix). 20 decoys sit strictly BETWEEN the two
  // target timestamps -- exactly enough to crowd the target out of the
  // top-20-newest window if its OLD timestamp were the one tracked.
  const decoys = Array.from({ length: 20 }, (_, index) =>
    selfWaiverMarkerCollectionComment({
      id: index + 1,
      expiresAt: '2026-07-30T12:00:00Z',
      runId: String(2000 + index),
      createdAt: `2026-07-30T${String(index + 1).padStart(2, '0')}:00:00Z`,
    }),
  );
  const targetFirstOccurrence = selfWaiverMarkerCollectionComment({
    id: 21,
    expiresAt: '2026-08-01T00:05:00Z',
    runId: '999',
    createdAt: '2026-07-30T00:00:00Z',
  });
  const targetSecondOccurrence = selfWaiverMarkerCollectionComment({
    id: 22,
    expiresAt: '2026-08-01T00:05:00Z',
    runId: '999',
    createdAt: '2026-07-31T23:50:00Z',
  });
  const report = runSelfWaiverCollection({
    comments: {
      42: [targetFirstOccurrence, ...decoys, targetSecondOccurrence],
    },
    changedFiles: { 42: ['.github/idd/config.json'] },
    workflowRuns: {
      'o/r/999': {
        path: '.github/workflows/idd-advisory-convergence.yml',
        head_sha: SELF_WAIVER_PR_HEAD_SHA,
        head_repository: { full_name: 'o/r' },
        event: 'pull_request_target',
      },
      // No entries for the 20 decoy run-ids (2000-2019): if the bounded
      // lookup ever selects one instead of the target run-id, the fake
      // adapter throws and that decoy stays unverified -- harmless
      // either way, keeping this test's only signal the target's own
      // inclusion/exclusion.
    },
  });
  const staleSelfWaiver = report.staleSelfWaiver as { stale: boolean };
  assert.equal(staleSelfWaiver.stale, true);
});

test('an oversized CODEOWNERS file is a repository-file-too-large blocker and the readiness result is not ready (#5342)', () => {
  const report = runPreMergeReadinessSmoke(true, { oversizedCodeowners: true });
  assert.equal(report.ready, false);
  const blockers = report.repositoryFileBlockers as Array<{
    path: string;
    gate: string;
  }>;
  assert.deepEqual(
    blockers.map((blocker) => [blocker.path, blocker.gate]),
    [['.github/CODEOWNERS', 'repository-file-too-large']],
  );
});

// ---------------------------------------------------------------------------
// Large repository-file reads through the production adapter (#5379).
//
// The fake-port tests above skip the adapter's listing request and its raw
// body decoding, and the adapter tests call `getRepositoryFileBytesAtRef`
// directly without running the collector. The tests below run
// `collectPreMergeReadiness` in-process with the production GitHub adapter and
// a stub `gh` on PATH. The collector's `createPort` seam wraps that adapter so
// each read it returns is recorded, and the stub logs every argv, so request
// order is observed rather than inferred.
//
// Two seams are injected, as the CLI does not inject them: the scope-overrun
// merge base is a fixed SHA, because the stub has no git checkout for
// `git merge-base`, and the activation is null, which is what the CLI gets
// from a working directory that names no repository. Every file read still
// goes through the production adapter and the stub.
// ---------------------------------------------------------------------------

const MIB = 1024 * 1024;
const MERGE_BASE_SHA = 'b'.repeat(40);
const CODEOWNERS_RULE = '* @reviewer-user @second-owner';
const RAW_ACCEPT = 'Accept: application/vnd.github.raw';

type LargeFixture = { path: string; bytes: Buffer };

type RecordedRead = {
  path: string;
  ref: string;
  outcome: string;
  bytes: Buffer | null;
};

function isWhitespaceByte(byte: number | undefined): boolean {
  return byte === 0x20 || byte === 0x0a || byte === 0x0d || byte === 0x09;
}

function assertWhitespaceBracketed(bytes: Buffer, label: string): void {
  assert.ok(
    isWhitespaceByte(bytes[0]) && isWhitespaceByte(bytes[bytes.length - 1]),
    `${label} must begin and end with whitespace`,
  );
}

function gitBlobSha(bytes: Buffer): string {
  return createHash('sha1')
    .update(`blob ${bytes.length}\0`)
    .update(bytes)
    .digest('hex');
}

/**
 * Exactly `totalBytes` bytes of CODEOWNERS-safe text: a newline, then filler
 * comment lines and blank lines, then `closingLine` and a newline. The closing
 * line is the last content, so a truncated read loses it.
 */
function textFixture(totalBytes: number, closingLine: string): Buffer {
  const bytes = Buffer.alloc(totalBytes, 0x0a);
  const closing = Buffer.from(`${closingLine}\n`, 'utf8');
  const bodyEnd = totalBytes - closing.length;
  const filler = Buffer.from(`# ${'filler '.repeat(8)}\n`, 'utf8');
  for (
    let offset = 1;
    offset + filler.length <= bodyEnd;
    offset += filler.length
  ) {
    filler.copy(bytes, offset);
  }
  closing.copy(bytes, bodyEnd);
  assertWhitespaceBracketed(bytes, 'text fixture');
  return bytes;
}

/** A sync manifest padded with spaces to exactly `totalBytes`; still JSON. */
function syncManifestFixture(totalBytes: number): Buffer {
  const bytes = Buffer.alloc(totalBytes, 0x20);
  const json = Buffer.from(JSON.stringify({ syncPairs: [] }), 'utf8');
  bytes[0] = 0x0a;
  json.copy(bytes, 1);
  bytes[totalBytes - 1] = 0x0a;
  assertWhitespaceBracketed(bytes, 'sync manifest fixture');
  return bytes;
}

function claimIssueBody(candidates: readonly string[]): string {
  return [
    'Implement the claimed change.',
    '',
    '## Candidate files',
    '',
    ...candidates.map((path) => `- \`${path}\``),
    '',
    '## Acceptance Criteria',
    '',
    '- Keep the work reviewable.',
    '',
    '<!-- idd-skill-effort: M -->',
  ].join('\n');
}

function runLargeFileReadiness(run: {
  claimBound: boolean;
  fixtures: readonly LargeFixture[];
  changedFiles: readonly string[];
  reviewerLogins?: readonly string[];
}): {
  report: Record<string, unknown>;
  reads: RecordedRead[];
  requests: string[][];
} {
  const root = mkdtempSync(join(tmpdir(), 'idd-readiness-large-files-'));
  try {
    const repositoryFiles = run.fixtures.map((fixture, index) => {
      const file = join(root, `fixture-${index}.bin`);
      writeFileSync(file, fixture.bytes);
      return {
        path: fixture.path,
        file,
        sha: gitBlobSha(fixture.bytes),
        size: fixture.bytes.length,
      };
    });
    const invocationLogPath = join(root, 'gh-invocations.jsonl');
    const restore = stubExecutable(
      'gh',
      buildStubGhScript(true, {
        closingIssuesReferences: run.claimBound
          ? [{ number: CLAIM_ISSUE }]
          : [],
        changedFiles: [...run.changedFiles],
        reviewerLogins: run.reviewerLogins
          ? [...run.reviewerLogins]
          : undefined,
        claimIssue: run.claimBound
          ? {
              title: 'feat: read large repository files',
              body: claimIssueBody(run.changedFiles),
            }
          : undefined,
        repositoryFiles,
        invocationLogPath,
      }),
    );
    try {
      const reads: RecordedRead[] = [];
      const createPort = (owner: string, repo: string) => {
        const port = createGithubProviderAdapter(owner, repo);
        const readRaw = port.getRepositoryFileBytesAtRef.bind(port);
        port.getRepositoryFileBytesAtRef = (readOwner, readRepo, path, ref) => {
          const outcome = readRaw(readOwner, readRepo, path, ref);
          reads.push({
            path,
            ref,
            outcome: outcome.outcome,
            bytes: outcome.outcome === 'ok' ? outcome.bytes : null,
          });
          return outcome;
        };
        return port;
      };
      const argv = [
        '--pr',
        String(PR_NUMBER),
        '--owner',
        OWNER,
        '--repo',
        REPO,
        '--now',
        '2026-08-01T00:00:00Z',
      ];
      if (run.claimBound) {
        argv.push('--claim-issue', String(CLAIM_ISSUE), '--claim-id', 'c1');
      } else {
        argv.push('--claimless');
      }
      const report = collectPreMergeReadiness(
        argv,
        createPort,
        undefined,
        () => null,
        () => MERGE_BASE_SHA,
      );
      const requests = readFileSync(invocationLogPath, 'utf8')
        .split('\n')
        .filter((line) => line !== '')
        .map((line) => JSON.parse(line) as string[]);
      return {
        report: report as unknown as Record<string, unknown>,
        reads,
        requests,
      };
    } finally {
      restore();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function readOf(
  reads: readonly RecordedRead[],
  path: string,
  ref: string,
): RecordedRead {
  const matches = reads.filter(
    (read) => read.path === path && read.ref === ref,
  );
  assert.equal(
    matches.length,
    1,
    `expected one read of ${path} at ${ref}, saw ${matches.length}`,
  );
  const [read] = matches;
  assert.ok(read, `read of ${path} at ${ref}`);
  return read;
}

/** The decoded bytes the collector received equal the whole fixture. */
function assertReadMatchesFixture(read: RecordedRead, fixture: Buffer): void {
  const label = `${read.path} at ${read.ref}`;
  assert.equal(read.outcome, 'ok', `${label}: read outcome`);
  assert.ok(read.bytes !== null, `${label}: no decoded bytes`);
  assert.equal(read.bytes.length, fixture.length, `${label}: decoded length`);
  assert.equal(
    Buffer.compare(read.bytes, fixture),
    0,
    `${label}: decoded bytes differ from the fixture`,
  );
}

function endpointsFor(
  path: string,
  ref: string,
): { listing: string; raw: string } {
  // The fixture paths are plain ASCII, so the endpoints need no encoding.
  const base = `repos/${REPO_REF}/contents`;
  const parent = path.split('/').slice(0, -1).join('/');
  return {
    listing:
      parent === '' ? `${base}?ref=${ref}` : `${base}/${parent}?ref=${ref}`,
    raw: `${base}/${path}?ref=${ref}`,
  };
}

/** The parent listing request for `path` is logged before its raw request. */
function assertListingPrecedesRaw(
  requests: readonly string[][],
  path: string,
  ref: string,
): void {
  const { listing, raw } = endpointsFor(path, ref);
  const listingIndex = requests.findIndex(
    (args) => args.length === 2 && args[0] === 'api' && args[1] === listing,
  );
  const rawIndex = requests.findIndex(
    (args) => args[0] === 'api' && args[1] === raw && args[3] === RAW_ACCEPT,
  );
  assert.notEqual(rawIndex, -1, `no raw request for ${path} at ${ref}`);
  assert.notEqual(listingIndex, -1, `no listing request ${listing}`);
  assert.ok(
    listingIndex < rawIndex,
    `listing ${listing} (log line ${listingIndex}) must precede raw ${raw} (log line ${rawIndex})`,
  );
}

/** Checks every raw request in the log against its parent listing. */
function countRawRequestsAfterListings(requests: readonly string[][]): number {
  const prefix = `repos/${REPO_REF}/contents/`;
  let checked = 0;
  for (const args of requests) {
    if (args[0] !== 'api' || args[3] !== RAW_ACCEPT) continue;
    const [rawPath = '', ref = ''] = (args[1] ?? '')
      .slice(prefix.length)
      .split('?ref=');
    assertListingPrecedesRaw(requests, rawPath, ref);
    checked += 1;
  }
  return checked;
}

test('readiness base read returns a 5 MiB changed path in full', () => {
  const path = 'src/large-base.txt';
  const fixture = textFixture(5 * MIB, '# end of base file');
  const run = runLargeFileReadiness({
    claimBound: true,
    fixtures: [{ path, bytes: fixture }],
    changedFiles: [path],
  });
  assertReadMatchesFixture(readOf(run.reads, path, MERGE_BASE_SHA), fixture);
  assertListingPrecedesRaw(run.requests, path, MERGE_BASE_SHA);
});

test('readiness base file read returns 5 MiB in full', () => {
  // The sync manifest is read at the merge base in every scope-overrun run, so
  // it is a base file read that needs no changed path.
  const path = 'audit/sync-manifest.json';
  const fixture = syncManifestFixture(5 * MIB);
  const run = runLargeFileReadiness({
    claimBound: true,
    fixtures: [{ path, bytes: fixture }],
    changedFiles: ['src/scripts/example.mts'],
  });
  assertReadMatchesFixture(readOf(run.reads, path, MERGE_BASE_SHA), fixture);
  assertListingPrecedesRaw(run.requests, path, MERGE_BASE_SHA);
});

test('readiness CODEOWNERS read returns 5 MiB in full with derived logins', () => {
  const path = '.github/CODEOWNERS';
  const fixture = textFixture(5 * MIB, CODEOWNERS_RULE);
  const changedFiles = ['src/scripts/example.mts'];
  const run = runLargeFileReadiness({
    claimBound: false,
    fixtures: [{ path, bytes: fixture }],
    changedFiles,
    reviewerLogins: ['reviewer-user', 'second-owner', 'outsider-user'],
  });
  const read = readOf(run.reads, path, 'main');
  assertReadMatchesFixture(read, fixture);
  assert.equal(
    read.bytes?.toString('utf8'),
    fixture.toString('utf8'),
    'CODEOWNERS text',
  );
  assertListingPrecedesRaw(run.requests, path, 'main');

  // The logins the fixture text produces, from the same resolver readiness
  // runs over the full text. The closing rule is the only source of owners.
  const producedByText = [
    ...resolveCodeownersForFiles(fixture.toString('utf8'), changedFiles)
      .codeownerUserLogins,
  ]
    .map(String)
    .sort();
  assert.deepEqual(producedByText, ['reviewer-user', 'second-owner']);

  // The readiness result names the CODEOWNERS logins in
  // `codeownerSelfApproval.directCodeownerUserLogins`, and flags the reviewers
  // whose write access makes them eligible codeowners (`isCodeowner`).
  const reviewerStates = run.report.reviewerStates as {
    codeownerSelfApproval: { directCodeownerUserLogins: string[] };
    latestByAuthor: Array<{ login: string; isCodeowner: boolean }>;
  };
  assert.deepEqual(
    [...reviewerStates.codeownerSelfApproval.directCodeownerUserLogins].sort(),
    producedByText,
  );
  const reportedLogins = reviewerStates.latestByAuthor
    .filter((entry) => entry.isCodeowner)
    .map((entry) => entry.login)
    .sort();
  assert.deepEqual(reportedLogins, producedByText);
});

test('readiness reads of a 50 MiB file are complete', () => {
  const path = '.github/CODEOWNERS';
  const fixture = textFixture(50 * MIB, CODEOWNERS_RULE);
  const run = runLargeFileReadiness({
    claimBound: true,
    fixtures: [{ path, bytes: fixture }],
    changedFiles: [path],
  });
  assertReadMatchesFixture(readOf(run.reads, path, MERGE_BASE_SHA), fixture);
  assertReadMatchesFixture(readOf(run.reads, path, 'main'), fixture);
  assertListingPrecedesRaw(run.requests, path, MERGE_BASE_SHA);
  assertListingPrecedesRaw(run.requests, path, 'main');
});

test('readiness base read returns a file at exactly the limit', () => {
  // RAW_FILE_BYTES_LIMIT is 104_857_600. A listing size equal to it is still
  // read raw, and only a larger size is reported too-large.
  const path = 'src/exact-limit.txt';
  const fixture = textFixture(104_857_600, '# end of base file');
  const run = runLargeFileReadiness({
    claimBound: true,
    fixtures: [{ path, bytes: fixture }],
    changedFiles: [path],
  });
  assertReadMatchesFixture(readOf(run.reads, path, MERGE_BASE_SHA), fixture);
  assertListingPrecedesRaw(run.requests, path, MERGE_BASE_SHA);
});

/** Each named read has its parent listing logged before its raw request. */
function assertReadsFollowListings(
  run: { requests: string[][] },
  reads: ReadonlyArray<{ path: string; ref: string }>,
): void {
  for (const read of reads) {
    assertListingPrecedesRaw(run.requests, read.path, read.ref);
  }
  assert.ok(
    countRawRequestsAfterListings(run.requests) >= reads.length,
    'every raw request in the run follows its parent listing',
  );
}

test('readiness sends the listing request before the raw request', () => {
  // The ordering rule is asserted for every large read in the focused tests
  // above, through assertReadsFollowListings. This test checks the same rule on
  // a small file, so CI does not repeat the large transfers.
  const path = 'src/small-base.txt';
  const run = runLargeFileReadiness({
    claimBound: true,
    fixtures: [{ path, bytes: textFixture(4_096, '# end of base file') }],
    changedFiles: [path],
  });
  assertReadsFollowListings(run, [{ path, ref: MERGE_BASE_SHA }]);
});
