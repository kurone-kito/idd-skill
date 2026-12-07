import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { classifyDiscoverInterruption } from '../src/scripts/discover-progress.mts';
import {
  GhPaginatedResponseLimitError,
  tagGhCommandError,
} from '../src/scripts/gh-exec.mts';
import { createLoadControlRefusal } from '../src/scripts/github-api-refusal.mts';
import { classifyHelperError } from '../src/scripts/helper-cli-runner.mts';
import {
  createGithubProviderAdapter,
  fetchLastEditedAtByNodeId,
  fetchReviewThreadCommentUserContentEdits,
  type GithubProviderAdapterDeps,
  readChangeRequestClosingIssueReferences,
} from '../src/scripts/provider-adapter-github.mts';

// #3335: realistic gh 2.101.0 HTTP-failure shapes, shared with
// gh-http-status.test.mts and discover-readiness-check.test.mts.
const GH_ERROR_FIXTURES = JSON.parse(
  readFileSync(new URL('./fixtures/gh-errors.json', import.meta.url), 'utf8'),
) as {
  cases: Record<string, { status: number; stderr?: string; stdout?: string }>;
};

function ghErrorFixture(id: string): Error & { stderr?: string } {
  const fixture = GH_ERROR_FIXTURES.cases[id];
  assert.ok(fixture, `missing gh-errors.json fixture: ${id}`);
  // No `.status`/`.code` field: a real gh child-process error always exits
  // `1` regardless of HTTP status, so a test-only `.status` would pin a
  // classification path gh never actually exercises (#3335).
  return Object.assign(new Error(`gh failed (fixture: ${id})`), {
    stderr: fixture.stderr,
  });
}

/**
 * A fixture error's `.message` never modeled a real `ghTextAsync`
 * rejection: Node's `execFile`/`util.promisify` synthesizes `.message` as
 * `Command failed: <full command line>\n<stderr>`, which always embeds
 * the invoked `repos/{owner}/{repo}/issues/{n}` endpoint regardless of
 * what `wrapTraversalGhFailure` itself constructs. A test built only from
 * `ghErrorFixture` cannot catch a wording-classification leak through
 * `.message` (Copilot review, #3335) -- this constructs the real shape
 * instead.
 */
function nodeExecFileShapedGhError(
  owner: string,
  repo: string,
  number: number,
  fixtureId: string,
): Error & { stderr: string; stdout: string } {
  const fixture = GH_ERROR_FIXTURES.cases[fixtureId];
  assert.ok(
    fixture?.stderr,
    `missing gh-errors.json fixture stderr: ${fixtureId}`,
  );
  const cmd = `gh api repos/${owner}/${repo}/issues/${number} --jq .`;
  return Object.assign(new Error(`Command failed: ${cmd}\n${fixture.stderr}`), {
    stderr: fixture.stderr,
    stdout: '',
  });
}

function fakeDeps(
  overrides: Partial<GithubProviderAdapterDeps>,
): GithubProviderAdapterDeps {
  return {
    ghText: () => {
      throw new Error('ghText not stubbed for this test');
    },
    ghApiJson: () => {
      throw new Error('ghApiJson not stubbed for this test');
    },
    resolveViewerLogin: () => {
      throw new Error('resolveViewerLogin not stubbed for this test');
    },
    ghTextAsync: () => {
      throw new Error('ghTextAsync not stubbed for this test');
    },
    ghBytesUnbounded: () => {
      throw new Error('ghBytesUnbounded not stubbed for this test');
    },
    // No-op by default so a test exercising postWorkItemComment's retry
    // path (#2460) never actually sleeps; override per-test to assert on
    // invocation count/delay when that matters.
    sleepSync: () => {},
    ...overrides,
  } as GithubProviderAdapterDeps;
}

// ---------------------------------------------------------------------------
// getWorkItem (#2266): its own doc comment in provider-port.mts promises a
// typed ProviderError on any non-404 failure -- the pre-fix implementation
// rethrew the raw gh-exec error unwrapped instead, contradicting its own
// contract and the issue's own AC4 ("provider errors normalize into the
// contract's categories"). No existing caller catches this throw at all
// (every consumer just lets it propagate, fail-closed), so nothing depended
// on the old raw shape. Found by Copilot review, #2400.
// ---------------------------------------------------------------------------

test('getWorkItem returns null on a genuine 404, unaffected by the ProviderError wrap', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghApiJson: () => {
        const error = new Error('HTTP 404') as Error & { stderr?: string };
        error.stderr = 'gh: Not Found (HTTP 404)';
        throw error;
      },
    }),
  );
  assert.equal(port.getWorkItem(900), null);
});

test('getWorkItem throws a typed ProviderError on a non-404 failure', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghApiJson: () => {
        const error = new Error('boom') as Error & { stderr?: string };
        error.stderr = 'gh: Internal Server Error (HTTP 500)';
        throw error;
      },
    }),
  );
  assert.throws(
    () => port.getWorkItem(900),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      const providerError = error as Error & {
        category?: string;
        cause?: unknown;
      };
      assert.equal(providerError.category, 'unavailable');
      assert.match(providerError.message, /HTTP 500/);
      assert.ok(providerError.cause instanceof Error);
      return true;
    },
  );
});

// ---------------------------------------------------------------------------
// searchWorkItems (#2266): its own doc comment says "like listOpenWorkItems"
// -- raw REST lowercase state, deliberately not uppercased -- but the
// implementation uppercased it, diverging from that documented contract and
// from listOpenWorkItems's own behavior for the same field. Found by
// Copilot review, #2400.
// ---------------------------------------------------------------------------

test('searchWorkItems preserves REST raw lowercase state, like listOpenWorkItems', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghApiJson: () => ({
        items: [{ number: 900, title: 'issue 900', state: 'open' }],
      }),
    }),
  );
  const [item] = port.searchWorkItems('some query');
  assert.equal(item.state, 'open');
});

// ---------------------------------------------------------------------------
// listOpenWorkItems createdAt (#2243, Copilot review on PR #2557):
// getWorkItem already mapped REST's created_at into ProviderWorkItem's
// createdAt field, but listOpenWorkItems's own row mapping omitted it --
// discover-orphan-filter.mts's triage-verdict staleness anchor reads
// createdAt straight off this bulk result (no secondary per-issue fetch),
// so the gap silently made that exclusion never fire for a never-edited
// issue in real runs, while every test using a hand-built fixture (bypassing
// this REST-shape mapping) stayed green.
// ---------------------------------------------------------------------------

test('listOpenWorkItems maps REST created_at into createdAt, like getWorkItem', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghApiJson: () => [
        {
          number: 900,
          title: 'issue 900',
          state: 'open',
          created_at: '2026-08-01T00:00:00Z',
        },
      ],
    }),
  );
  const [item] = port.listOpenWorkItems();
  assert.equal(item.createdAt, '2026-08-01T00:00:00Z');
});

// #2767 (CodeRabbit review, PR #2840): same gap, same shape, for `user` --
// getWorkItem already mapped REST's `user` into ProviderWorkItem's `user`
// field, but listOpenWorkItems's own row mapping omitted it too.
// discover-orphan-filter.mts's live CLI wiring reads the author login for
// the `trustedEditor` structural-evidence signal straight off this bulk
// result, so the gap silently made that signal fail closed for every live
// orphan candidate, while every test using a hand-built fixture (bypassing
// this REST-shape mapping) stayed green.
test('listOpenWorkItems maps REST user into user, like getWorkItem', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghApiJson: () => [
        {
          number: 901,
          title: 'issue 901',
          state: 'open',
          user: { login: 'alice' },
        },
      ],
    }),
  );
  const [item] = port.listOpenWorkItems();
  assert.deepEqual(item.user, { login: 'alice' });
});

// ---------------------------------------------------------------------------
// listRequiredChecks (#2266): the pre-migration ghJson/
// recoverJsonFromGhFailure recovery this method replaces, verified through
// the injectable deps seam (both recoveries have zero coverage otherwise --
// an earlier draft of this method had neither and would have thrown on both
// routine cases).
// ---------------------------------------------------------------------------

test('listRequiredChecks recovers an empty set when gh reports no required checks', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        const error = new Error('gh failed') as Error & { stderr?: string };
        error.stderr = "no required checks reported on the 'main' branch";
        throw error;
      },
    }),
  );
  assert.deepEqual(port.listRequiredChecks(42), []);
});

test('listRequiredChecksSummary preserves the explicit no-required-checks signal', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        const error = new Error('gh failed') as Error & {
          stderr?: string;
        };
        error.stderr = "no required checks reported on the 'main' branch";
        throw error;
      },
    }),
  );
  assert.deepEqual(port.listRequiredChecksSummary(42), {
    checks: [],
    noRequiredChecksConfigured: true,
  });
});

test('listRequiredChecksSummary keeps a valid empty JSON result fail-closed', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({ ghText: () => '[]' }),
  );
  assert.deepEqual(port.listRequiredChecksSummary(42), {
    checks: [],
    noRequiredChecksConfigured: false,
  });
});

test('listRequiredChecks recovers from a non-zero exit that still emitted JSON on stdout', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        const error = new Error('gh failed') as Error & {
          stderr?: string;
          stdout?: string;
        };
        error.stderr = 'some checks are still pending';
        error.stdout = JSON.stringify([
          { name: 'ci', state: 'IN_PROGRESS', completedAt: null },
        ]);
        throw error;
      },
    }),
  );
  assert.deepEqual(port.listRequiredChecks(42), [
    { name: 'ci', state: 'IN_PROGRESS', completedAt: null },
  ]);
});

test('listRequiredChecks rethrows when neither recovery applies', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        const error = new Error('gh failed') as Error & { stderr?: string };
        error.stderr = 'authentication required';
        throw error;
      },
    }),
  );
  assert.throws(() => port.listRequiredChecks(42), /gh failed/);
});

// ---------------------------------------------------------------------------
// listChangeRequestReviewThreads (#2266): full-walk pagination and the
// missing-endCursor fail-fast, both preserved from
// resume-route-selection.mts's pre-migration fetchReviewThreads loop.
// ---------------------------------------------------------------------------

test('listChangeRequestReviewThreads walks every page and flattens isResolved', () => {
  const pages = [
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [{ isResolved: true }, { isResolved: false }],
              pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
            },
          },
        },
      },
    }),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [{ isResolved: null }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  ];
  let call = 0;
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        const page = pages[call];
        call += 1;
        return page;
      },
    }),
  );
  assert.deepEqual(port.listChangeRequestReviewThreads(7), [
    { isResolved: true },
    { isResolved: false },
    { isResolved: null },
  ]);
  assert.equal(call, 2);
});

test('listChangeRequestReviewThreads throws when hasNextPage is true but endCursor is missing', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [],
                  pageInfo: { hasNextPage: true, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.listChangeRequestReviewThreads(7),
    /missing endCursor/,
  );
});

// ---------------------------------------------------------------------------
// resolveViewerLoginSafe (#2266): idd-roadmap-audit-execute.mts's own
// resolveViewerLogin/fetchViewerLogin (#1396) is deleted in favor of this
// method, now its sole consumer -- these three cases are moved, not new.
// ---------------------------------------------------------------------------

test('resolveViewerLoginSafe normalizes a successful login to lowercase', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({ ghText: () => 'Some-User' }),
  );
  assert.deepEqual(port.resolveViewerLoginSafe(), {
    viewerLogin: 'some-user',
    viewerLoginUnavailable: false,
  });
});

test('resolveViewerLoginSafe reports unavailable when ghText throws', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        throw new Error('gh failed');
      },
    }),
  );
  assert.deepEqual(port.resolveViewerLoginSafe(), {
    viewerLogin: '',
    viewerLoginUnavailable: true,
  });
});

test('resolveViewerLoginSafe reports unavailable on a blank-but-successful response', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({ ghText: () => '   ' }),
  );
  assert.deepEqual(port.resolveViewerLoginSafe(), {
    viewerLogin: '',
    viewerLoginUnavailable: true,
  });
});

// ---------------------------------------------------------------------------
// getWorkItemClosingPullRequestsPage / getConnectedPullRequestEventsPage
// (#2266): idd-roadmap-audit-execute.mts's hasOpenClosingPr/
// hasOpenConnectedPr distinguished an absent issue node from an absent
// connection on an otherwise-present issue -- both funnel through the same
// optional chain here, so both are covered.
// ---------------------------------------------------------------------------

test('getWorkItemClosingPullRequestsPage returns a normal page with number and repository (#3871)', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  nodes: [
                    {
                      state: 'OPEN',
                      number: 3875,
                      repository: { nameWithOwner: 'kurone-kito/idd-skill' },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.deepEqual(port.getWorkItemClosingPullRequestsPage(1048, null), {
    nodes: [
      {
        state: 'OPEN',
        number: 3875,
        repository: 'kurone-kito/idd-skill',
      },
    ],
    hasNextPage: false,
    endCursor: null,
  });
});

test('getWorkItemClosingPullRequestsPage leaves a missing number or repository undefined (#3871)', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  nodes: [{ state: 'OPEN', number: 'x', repository: null }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  const [node] = port.getWorkItemClosingPullRequestsPage(1048, null).nodes;
  assert.equal(node?.number, undefined);
  assert.equal(node?.repository, undefined);
});

test('getWorkItemClosingPullRequestsPage throws on a node without a string state (#3871)', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  nodes: [{ state: null, number: 1, repository: null }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getWorkItemClosingPullRequestsPage(1048, null),
    /without a known PullRequest state/,
  );
});

test('getWorkItemClosingPullRequestsPage throws on an unknown PullRequest state (#3871)', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  nodes: [{ state: 'UNKNOWN', number: 1, repository: null }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getWorkItemClosingPullRequestsPage(1048, null),
    /without a known PullRequest state/,
  );
});

test('getWorkItemClosingPullRequestsPage turns a non-string cursor into null (#3871)', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  nodes: [{ state: 'OPEN', number: 1, repository: null }],
                  pageInfo: { hasNextPage: true, endCursor: 7 },
                },
              },
            },
          },
        }),
    }),
  );
  const page = port.getWorkItemClosingPullRequestsPage(1048, null);
  assert.equal(page.endCursor, null);
  assert.equal(page.hasNextPage, true);
});

test('getWorkItemClosingPullRequestsPage throws on a GraphQL errors entry (#3871)', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
          errors: [{ message: 'rate limited' }],
        }),
    }),
  );
  assert.throws(
    () => port.getWorkItemClosingPullRequestsPage(1048, null),
    /rate limited|getWorkItemClosingPullRequestsPage/,
  );
});

test('getWorkItemClosingPullRequestsPage throws on a connection without nodes or pageInfo (#3871)', () => {
  const withoutNodes = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => withoutNodes.getWorkItemClosingPullRequestsPage(1048, null),
    /malformed/,
  );
  const nonBooleanHasNext = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                closedByPullRequestsReferences: {
                  nodes: [],
                  pageInfo: { hasNextPage: 'no' },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => nonBooleanHasNext.getWorkItemClosingPullRequestsPage(1048, null),
    /malformed/,
  );
});

test('getWorkItemClosingPullRequestsPage throws when the issue node is null/absent', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => JSON.stringify({ data: { repository: { issue: null } } }),
    }),
  );
  assert.throws(
    () => port.getWorkItemClosingPullRequestsPage(1048, null),
    /connection is null\/absent/,
  );
});

test('getWorkItemClosingPullRequestsPage throws when the connection itself is null/absent', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: { closedByPullRequestsReferences: null },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getWorkItemClosingPullRequestsPage(1048, null),
    /connection is null\/absent/,
  );
});

// ---------------------------------------------------------------------------
// getWorkItemUserContentEditTimestamps (#2762). Codex review, PR #2836: the
// pre-fix implementation defaulted a null/absent `issue`, `userContentEdits`
// connection, or missing `nodes` to an empty array -- indistinguishable from
// a genuinely edit-free issue. Every caller of this method treats a throw as
// "anchor unknown" and degrades accordingly (never falling back to the bare
// `created_at` anchor #2762 fixes), so silently coercing a real read failure
// to `[]` here would reintroduce that exact bug one layer down. Mirrors
// getWorkItemClosingPullRequestsPage's own null-node/null-connection tests
// above.
// ---------------------------------------------------------------------------

test('getWorkItemUserContentEditTimestamps returns editedAt values in order', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                userContentEdits: {
                  nodes: [
                    { editedAt: '2026-09-08T15:16:28Z' },
                    { editedAt: '2026-09-09T01:08:31Z' },
                  ],
                },
              },
            },
          },
        }),
    }),
  );
  assert.deepEqual(port.getWorkItemUserContentEditTimestamps(2738), [
    '2026-09-08T15:16:28Z',
    '2026-09-09T01:08:31Z',
  ]);
});

test('getWorkItemUserContentEditTimestamps returns an empty array for a genuinely empty connection', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { repository: { issue: { userContentEdits: { nodes: [] } } } },
        }),
    }),
  );
  assert.deepEqual(port.getWorkItemUserContentEditTimestamps(2738), []);
});

test('getWorkItemUserContentEditTimestamps fetches only a single bounded page even when hasPreviousPage is true (Codex review, PR #2840, round 12)', () => {
  // The newest edit is always present in the newest `last:100` page,
  // regardless of total edit count, and every real caller only needs the
  // maximum timestamp -- delegating to the full backward-paginated
  // getWorkItemUserContentEdits (added for the trustedEditor signal,
  // which genuinely needs every editor) previously multiplied GraphQL
  // cost for a large edit history and could throw past 1,000 edits for a
  // read that only ever needed one timestamp.
  let call = 0;
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: (args) => {
        call += 1;
        assert.ok(
          !args.some((arg) => String(arg).startsWith('before=')),
          'the single page must not send a before cursor',
        );
        return JSON.stringify({
          data: {
            repository: {
              issue: {
                userContentEdits: {
                  pageInfo: { hasPreviousPage: true, startCursor: 'CURSOR_1' },
                  nodes: [{ editedAt: '2026-09-09T01:08:31Z' }],
                },
              },
            },
          },
        });
      },
    }),
  );
  assert.deepEqual(port.getWorkItemUserContentEditTimestamps(2738), [
    '2026-09-09T01:08:31Z',
  ]);
  assert.equal(call, 1, 'must fetch exactly one page, never paginate');
});

test('getWorkItemUserContentEditTimestamps throws when the issue node is null/absent', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => JSON.stringify({ data: { repository: { issue: null } } }),
    }),
  );
  assert.throws(
    () => port.getWorkItemUserContentEditTimestamps(2738),
    /connection, or nodes is null\/absent/,
  );
});

test('getWorkItemUserContentEditTimestamps throws when the userContentEdits connection itself is null/absent', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { repository: { issue: { userContentEdits: null } } },
        }),
    }),
  );
  assert.throws(
    () => port.getWorkItemUserContentEditTimestamps(2738),
    /connection, or nodes is null\/absent/,
  );
});

test('getWorkItemUserContentEditTimestamps throws when nodes is missing from an otherwise-present connection', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { repository: { issue: { userContentEdits: {} } } },
        }),
    }),
  );
  assert.throws(
    () => port.getWorkItemUserContentEditTimestamps(2738),
    /connection, or nodes is null\/absent/,
  );
});

// #2767 (Codex/CodeRabbit review, PR #2840): a single `last:100` page
// silently dropped an untrusted editor beyond the most recent 100 edits --
// exactly the laundering path the `trustedEditor` signal exists to block.
// getWorkItemUserContentEdits now pages backward via
// `before`/`hasPreviousPage` until the full connection is read.

test('getWorkItemUserContentEdits pages backward across multiple pages and aggregates every editor', () => {
  let call = 0;
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: (args) => {
        call += 1;
        // First call omits the `before` variable entirely; the second
        // call must carry the first page's startCursor forward.
        if (call === 1) {
          assert.ok(
            !args.some((arg) => String(arg).startsWith('before=')),
            'first page must not send a before cursor',
          );
          return JSON.stringify({
            data: {
              repository: {
                issue: {
                  userContentEdits: {
                    pageInfo: {
                      hasPreviousPage: true,
                      startCursor: 'CURSOR_1',
                    },
                    nodes: [
                      {
                        editedAt: '2026-09-08T00:00:00Z',
                        editor: { login: 'trusted-actor' },
                      },
                    ],
                  },
                },
              },
            },
          });
        }
        assert.equal(call, 2);
        assert.ok(
          args.includes('before=CURSOR_1'),
          "second page must carry the first page's startCursor",
        );
        return JSON.stringify({
          data: {
            repository: {
              issue: {
                userContentEdits: {
                  pageInfo: { hasPreviousPage: false, startCursor: null },
                  nodes: [
                    {
                      editedAt: '2026-01-01T00:00:00Z',
                      editor: { login: 'untrusted-actor' },
                    },
                  ],
                },
              },
            },
          },
        });
      },
    }),
  );
  const edits = port.getWorkItemUserContentEdits(2840);
  assert.equal(call, 2);
  assert.deepEqual(edits.map((edit) => edit.editorLogin).sort(), [
    'trusted-actor',
    'untrusted-actor',
  ]);
});

test('getWorkItemUserContentEdits returns edits in ascending editedAt order even though the newer page is fetched first (Copilot review, PR #2840)', () => {
  let call = 0;
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        call += 1;
        // Page 1 (fetched first) holds the NEWER edit; page 2 (fetched
        // second, via `before:`) holds the OLDER one -- backward
        // pagination visits pages newest-first, so a naive
        // `allNodes.push(...page.nodes)` per page would append the older
        // page after the newer one, leaving the overall array
        // newest-first rather than ascending.
        if (call === 1) {
          return JSON.stringify({
            data: {
              repository: {
                issue: {
                  userContentEdits: {
                    pageInfo: {
                      hasPreviousPage: true,
                      startCursor: 'CURSOR_1',
                    },
                    nodes: [{ editedAt: '2026-09-08T00:00:00Z' }],
                  },
                },
              },
            },
          });
        }
        return JSON.stringify({
          data: {
            repository: {
              issue: {
                userContentEdits: {
                  pageInfo: { hasPreviousPage: false, startCursor: null },
                  nodes: [{ editedAt: '2026-01-01T00:00:00Z' }],
                },
              },
            },
          },
        });
      },
    }),
  );
  const edits = port.getWorkItemUserContentEdits(2840);
  assert.deepEqual(
    edits.map((edit) => edit.editedAt),
    ['2026-01-01T00:00:00Z', '2026-09-08T00:00:00Z'],
  );
});

test('getWorkItemUserContentEdits throws when hasPreviousPage is true but startCursor is absent', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                userContentEdits: {
                  pageInfo: { hasPreviousPage: true, startCursor: null },
                  nodes: [{ editedAt: '2026-09-08T00:00:00Z' }],
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getWorkItemUserContentEdits(2840),
    /hasPreviousPage is true but startCursor is absent/,
  );
});

test('getWorkItemUserContentEdits fails closed after exceeding the max page count', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                userContentEdits: {
                  pageInfo: {
                    hasPreviousPage: true,
                    startCursor: 'ALWAYS_MORE',
                  },
                  nodes: [{ editedAt: '2026-09-08T00:00:00Z' }],
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getWorkItemUserContentEdits(2840),
    /exceeded \d+ pages/,
  );
});

test('getConnectedPullRequestEventsPage returns a normal page', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                timelineItems: {
                  nodes: [{ __typename: 'ConnectedEvent' }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.deepEqual(port.getConnectedPullRequestEventsPage(1048, null), {
    events: [{ __typename: 'ConnectedEvent' }],
    hasNextPage: false,
    endCursor: null,
  });
});

test('getConnectedPullRequestEventsPage throws when the issue node is null/absent', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => JSON.stringify({ data: { repository: { issue: null } } }),
    }),
  );
  assert.throws(
    () => port.getConnectedPullRequestEventsPage(1048, null),
    /connection is null\/absent/,
  );
});

test('getConnectedPullRequestEventsPage throws when the connection itself is null/absent', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: { timelineItems: null },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getConnectedPullRequestEventsPage(1048, null),
    /connection is null\/absent/,
  );
});

// #3276: a genuine `gh` process failure (not merely a malformed/null JSON
// body) during the connected-PR lookup must also propagate, not read as an
// empty event list. resume-claim-routing.mts's `fetchOpenLinkedPrReferences`
// is this method's sole caller and relies on that propagation to
// distinguish "lookup failed" (PR state unknown) from "no connected PR"
// (a genuinely empty, successful result) -- see `getConnectedPullRequestEventsSingle`'s
// doc comment on this file's own `getConnectedPullRequestEventsSingle`
// implementation for the fail-open shape this method deliberately does not
// share.
test('getConnectedPullRequestEventsPage propagates a gh process failure instead of swallowing it as an empty result', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        throw new Error('gh: simulated process failure');
      },
    }),
  );
  assert.throws(
    () => port.getConnectedPullRequestEventsPage(1048, null),
    /simulated process failure/,
  );
});

// #3276 (Copilot review, PR #3386): a present `timelineItems` connection
// with a missing `nodes` or `pageInfo` field is malformed GraphQL data, not
// a legitimately empty terminal page. Before the fix, each field defaulted
// independently (`[]`, `false`, `null`), so this shape read as a successful
// empty page instead of throwing -- exactly the ambiguity
// fetchOpenLinkedPrReferences (resume-claim-routing.mts) relies on this
// method NOT having.
test('getConnectedPullRequestEventsPage throws when the connection is present but nodes is missing', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                timelineItems: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getConnectedPullRequestEventsPage(1048, null),
    /malformed \(missing nodes\/pageInfo\/hasNextPage\)/,
  );
});

test('getConnectedPullRequestEventsPage throws when the connection is present but pageInfo is missing', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                timelineItems: {
                  nodes: [{ __typename: 'ConnectedEvent' }],
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getConnectedPullRequestEventsPage(1048, null),
    /malformed \(missing nodes\/pageInfo\/hasNextPage\)/,
  );
});

// #3276 round 2 (Copilot review, PR #3386): `pageInfo` being present is not
// enough -- a `pageInfo: {}` shape (missing `hasNextPage`) previously passed
// the bare-truthiness check above and `hasNextPage ?? false` silently read
// unknown pagination state as a terminal page. Validate `hasNextPage` as an
// actual boolean.
test('getConnectedPullRequestEventsPage throws when pageInfo is present but hasNextPage is not a boolean', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                timelineItems: {
                  nodes: [{ __typename: 'ConnectedEvent' }],
                  pageInfo: { endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.getConnectedPullRequestEventsPage(1048, null),
    /malformed \(missing nodes\/pageInfo\/hasNextPage\)/,
  );
});

// A non-string endCursor (e.g. a stray number) must not be trusted verbatim
// as the pagination cursor either -- normalize to null rather than passing
// through a malformed value.
test('getConnectedPullRequestEventsPage normalizes a non-string endCursor to null', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                timelineItems: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: 12345 },
                },
              },
            },
          },
        }),
    }),
  );
  assert.deepEqual(port.getConnectedPullRequestEventsPage(1048, null), {
    events: [],
    hasNextPage: false,
    endCursor: null,
  });
});

// #3276 round 3 (Copilot review, PR #3386, High severity): a top-level
// GraphQL `errors` entry can accompany a partial `data` object that still
// looks like a valid connection -- this method must check `errors` first,
// the same choke point every other GraphQL-backed method in this file uses
// (`assertNoGraphqlErrors`), so a failed lookup never falls through to the
// connection validation as though it had succeeded.
test('getConnectedPullRequestEventsPage throws on a top-level GraphQL errors entry even with a valid-looking connection', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                timelineItems: {
                  nodes: [],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
          errors: [{ message: 'simulated partial-failure GraphQL error' }],
        }),
    }),
  );
  assert.throws(
    () => port.getConnectedPullRequestEventsPage(1048, null),
    /getConnectedPullRequestEventsPage failed: simulated partial-failure GraphQL error/,
  );
});

// ---------------------------------------------------------------------------
// getWorkItemForTraversalAsync (#2266): the bounded-retry (#1394) and
// no-retry-on-404/inaccessible classification discover-roadmap-graph.mts's
// pre-migration buildIssueLoader implemented locally, moved here since the
// guard bans importing withBoundedRetry into a migrated domain file.
// ---------------------------------------------------------------------------

// The load-bearing #1394 regression guard: gh itself exits cleanly but the
// captured stdout is cut short, so the failure surfaces as a JSON.parse
// throw on a RESOLVED string, not a thrown transport error. Faithful port
// of the pre-migration buildIssueLoader fixture -- parsing outside the
// retry task would let this SyntaxError escape uncaught.
test('getWorkItemForTraversalAsync retries once past a truncated-but-resolved response, then succeeds', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        if (calls === 1) {
          return '{"number": 900, "tit';
        }
        return JSON.stringify({ number: 900, title: 'issue 900' });
      },
    }),
  );
  const result = await port.getWorkItemForTraversalAsync(900);
  assert.deepEqual(result, {
    outcome: 'found',
    item: { number: 900, title: 'issue 900' },
  });
  assert.equal(calls, 2);
});

test('getWorkItemForTraversalAsync retries once past a thrown transient transport failure, then succeeds', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        if (calls === 1) {
          const error = new Error('truncated') as Error & { stderr?: string };
          error.stderr = 'unexpected end of JSON input';
          throw error;
        }
        return JSON.stringify({ number: 900, title: 'issue 900' });
      },
    }),
  );
  const result = await port.getWorkItemForTraversalAsync(900);
  assert.deepEqual(result, {
    outcome: 'found',
    item: { number: 900, title: 'issue 900' },
  });
  assert.equal(calls, 2);
});

test('getWorkItemForTraversalAsync rethrows after exhausting bounded attempts on a persistent failure', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        const error = new Error('HTTP 500') as Error & { stderr?: string };
        error.stderr = 'HTTP 500 (simulated persistent failure)';
        throw error;
      },
    }),
  );
  await assert.rejects(
    () => port.getWorkItemForTraversalAsync(900),
    /HTTP 500/,
  );
  assert.equal(calls, 3);
});

// #3682: a failed traversal call used to surface with its stderr and stdout
// empty and nothing else, so a throttle, a 5xx, a killed process and a network
// reset were indistinguishable. The wrapped error now states its exit
// status, signal and killed flag in the message (on its own line, so a
// line-anchored status pattern still classifies the rest) and on the
// non-enumerable `status`, `signal` and `killed` properties.
const EMPTY_OUTPUT_FAILURE = 'Command failed: gh api repos/o/r/issues/1 --jq .';

test('getWorkItemForTraversalAsync reports exit status, signal and killed state once every bounded attempt fails without output (#3682)', async () => {
  const cases: {
    label: string;
    evidence: Record<string, unknown>;
    suffix: string;
    status: number | null;
    signal: string | null;
    killed: boolean;
  }[] = [
    {
      label: 'a plain non-zero exit',
      evidence: { stderr: '', stdout: '', code: 1 },
      suffix: 'exit status: 1; signal: none; killed: false',
      status: 1,
      signal: null,
      killed: false,
    },
    {
      label: 'a process killed by a signal',
      evidence: {
        stderr: '',
        stdout: '',
        code: null,
        signal: 'SIGKILL',
        killed: true,
      },
      suffix: 'exit status: unknown; signal: SIGKILL; killed: true',
      status: null,
      signal: 'SIGKILL',
      killed: true,
    },
    {
      label:
        'a process killed from outside, which Node does not flag as killed',
      evidence: {
        stderr: '',
        stdout: '',
        code: null,
        signal: 'SIGKILL',
        killed: false,
      },
      suffix: 'exit status: unknown; signal: SIGKILL; killed: false',
      status: null,
      signal: 'SIGKILL',
      killed: false,
    },
    {
      label: 'a timeout',
      evidence: {
        stderr: '',
        stdout: '',
        code: null,
        signal: 'SIGTERM',
        killed: true,
      },
      suffix: 'exit status: unknown; signal: SIGTERM; killed: true',
      status: null,
      signal: 'SIGTERM',
      killed: true,
    },
    {
      label: 'a string error code',
      evidence: { stderr: '', stdout: '', code: 'ENOENT' },
      suffix: 'exit status: ENOENT; signal: none; killed: false',
      status: null,
      signal: null,
      killed: false,
    },
    {
      label: 'a status field instead of a code',
      evidence: { stderr: '', stdout: '', status: 2 },
      suffix: 'exit status: 2; signal: none; killed: false',
      status: 2,
      signal: null,
      killed: false,
    },
    {
      label: 'a status that wins over a code',
      evidence: { stderr: '', stdout: '', status: 2, code: 3 },
      suffix: 'exit status: 2; signal: none; killed: false',
      status: 2,
      signal: null,
      killed: false,
    },
    {
      label: 'a status that is not a safe integer',
      evidence: { stderr: '', stdout: '', status: Number.NaN, code: 1.5 },
      suffix: 'exit status: unknown; signal: none; killed: false',
      status: null,
      signal: null,
      killed: false,
    },
    {
      label: 'a killed flag that is not the boolean true',
      evidence: { stderr: '', stdout: '', code: 1, killed: 1 },
      suffix: 'exit status: 1; signal: none; killed: false',
      status: 1,
      signal: null,
      killed: false,
    },
    {
      label: 'a string code longer than the safe limit',
      evidence: { stderr: '', stdout: '', code: 'A'.repeat(65) },
      suffix: 'exit status: unknown; signal: none; killed: false',
      status: null,
      signal: null,
      killed: false,
    },
    {
      label: 'no evidence at all',
      evidence: {},
      suffix: 'exit status: unknown; signal: none; killed: false',
      status: null,
      signal: null,
      killed: false,
    },
    {
      label: 'an unsafe code or signal that must never reach the message',
      evidence: {
        stderr: '',
        stdout: '',
        code: 'bad code\n!',
        signal: 'SIG TERM',
      },
      suffix: 'exit status: unknown; signal: none; killed: false',
      status: null,
      signal: null,
      killed: false,
    },
  ];
  // Each exhausted retry sleeps for real (about 0.6-1.0 s), so the cases run
  // together on separate adapters.
  await Promise.all(
    cases.map(async (entry) => {
      let calls = 0;
      const port = createGithubProviderAdapter(
        'o',
        'r',
        fakeDeps({
          ghTextAsync: async () => {
            calls += 1;
            throw Object.assign(
              new Error(EMPTY_OUTPUT_FAILURE),
              entry.evidence,
            );
          },
        }),
      );
      const error = await port.getWorkItemForTraversalAsync(1).then(
        () => null,
        (rejected: unknown) => rejected,
      );
      assert.ok(error instanceof Error, entry.label);
      assert.equal(calls, 3, `${entry.label}: bounded retry is unchanged`);
      assert.ok(
        error.message.startsWith(EMPTY_OUTPUT_FAILURE),
        `${entry.label}: the original text stays first`,
      );
      assert.ok(
        error.message.endsWith(`\n[${entry.suffix}]`),
        `${entry.label}: suffix on its own line, got ${JSON.stringify(error.message)}`,
      );
      const carried = error as unknown as {
        status: unknown;
        signal: unknown;
        killed: unknown;
      };
      assert.equal(carried.status, entry.status, entry.label);
      assert.equal(carried.signal, entry.signal, entry.label);
      assert.equal(carried.killed, entry.killed, entry.label);
      for (const key of ['status', 'signal', 'killed']) {
        assert.equal(
          Object.keys(error).includes(key),
          false,
          `${entry.label}: ${key} stays non-enumerable`,
        );
      }
    }),
  );
});

test('getWorkItemForTraversalAsync survives a thrown value that is not an error object (#3682)', async () => {
  // A rejection carrying null, undefined or a bare string has no evidence to
  // read; the wrapper must still build its summary and suffix instead of
  // throwing a TypeError out of the retry loop.
  await Promise.all(
    [null, undefined, 'boom'].map(async (thrown) => {
      const port = createGithubProviderAdapter(
        'o',
        'r',
        fakeDeps({
          ghTextAsync: async () => {
            throw thrown;
          },
        }),
      );
      const error = await port.getWorkItemForTraversalAsync(1).then(
        () => null,
        (rejected: unknown) => rejected,
      );
      assert.ok(error instanceof Error, String(thrown));
      assert.equal(
        error.message,
        'gh api repos/o/r/issues/1 --jq . failed with no diagnostic output\n[exit status: unknown; signal: none; killed: false]',
        String(thrown),
      );
    }),
  );
});

test('getWorkItemForTraversalAsync still resolves a message-only 404 as not found after the suffix is added (#3682)', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        throw Object.assign(new Error('gh: HTTP 404'), { code: 1 });
      },
    }),
  );
  assert.deepEqual(await port.getWorkItemForTraversalAsync(1), {
    outcome: 'not-found',
  });
  assert.equal(calls, 1);
});

test('getWorkItemForTraversalAsync still retries an empty-output failure and returns the item once a later attempt succeeds (#3682)', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        if (calls === 1) {
          throw Object.assign(new Error(EMPTY_OUTPUT_FAILURE), {
            stderr: '',
            stdout: '',
            code: 1,
          });
        }
        return JSON.stringify({ number: 1, title: 'issue 1' });
      },
    }),
  );
  assert.deepEqual(await port.getWorkItemForTraversalAsync(1), {
    outcome: 'found',
    item: { number: 1, title: 'issue 1' },
  });
  assert.equal(calls, 2);
});

test('getWorkItemForTraversalAsync keeps classifying a message-only HTTP status line after the suffix is added (#3682)', async () => {
  // Both shapes put the status on a whole line of `.message` with empty
  // streams, which `deriveGhHttpStatus` anchors to a line: a same-line suffix
  // would have made them classify as no status, so they would be retried.
  for (const message of [
    'gh: HTTP 410',
    'HTTP 410: Gone (https://api.github.com/repos/o/r/issues/1)',
  ]) {
    let calls = 0;
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghTextAsync: async () => {
          calls += 1;
          throw Object.assign(new Error(message), { code: 1 });
        },
      }),
    );
    assert.deepEqual(
      await port.getWorkItemForTraversalAsync(1),
      { outcome: 'inaccessible' },
      message,
    );
    assert.equal(calls, 1, `${message}: resolved without a retry`);
  }
});

test('getWorkItemForTraversalAsync resolves not-found on a 404 immediately, without retry', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        throw ghErrorFixture('notFoundWithUrl404');
      },
    }),
  );
  const result = await port.getWorkItemForTraversalAsync(900);
  assert.deepEqual(result, { outcome: 'not-found' });
  assert.equal(calls, 1);
});

// #3335: previously set `error.status = 403` directly, a shape a real gh
// child-process error never produces (its exit status is always `1`
// regardless of HTTP status) -- the dead exit-code-based branch this
// test exercised passed only because of that fabricated shape. Rewritten
// onto a realistic stderr-text fixture instead.
test('getWorkItemForTraversalAsync resolves inaccessible on a SAML-enforcement 403 immediately, without retry', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        throw ghErrorFixture('samlEnforcement403');
      },
    }),
  );
  const result = await port.getWorkItemForTraversalAsync(900);
  assert.deepEqual(result, { outcome: 'inaccessible' });
  assert.equal(calls, 1);
});

test('getWorkItemForTraversalAsync resolves inaccessible on a deleted-issue 410 immediately, without retry', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        throw ghErrorFixture('deletedIssue410');
      },
    }),
  );
  const result = await port.getWorkItemForTraversalAsync(900);
  assert.deepEqual(result, { outcome: 'inaccessible' });
  assert.equal(calls, 1);
});

// A 403 secondary-rate-limit must keep retrying then rethrowing, never
// downgrade to 'inaccessible' -- the shared classifier's wording check
// deliberately excludes it (#3335).
test('getWorkItemForTraversalAsync rethrows a secondary-rate-limit 403 after exhausting retries', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        throw ghErrorFixture('secondaryRateLimit403');
      },
    }),
  );
  await assert.rejects(
    () => port.getWorkItemForTraversalAsync(900),
    /secondary rate limit/,
  );
  assert.equal(calls, 3);
});

// Copilot + CodeRabbit review, #3335: a repo/owner name containing
// "visibility" must never leak into the 403 wording classification via
// either wrapTraversalGhFailure's own wrapped error text or Node's own
// `execFile`/`ghTextAsync` `.message` synthesis (`Command failed: <full
// command line>\n<stderr>`, which embeds the endpoint regardless of what
// this file constructs) -- this still rethrows after bounded retries,
// exactly like the non-"visibility"-named case above, never downgrading
// to 'inaccessible'. Uses the realistic Node execFile error shape (not
// the plain `ghErrorFixture`, whose synthetic `.message` never modeled
// the endpoint at all and so could not have caught this).
test('getWorkItemForTraversalAsync does not let an owner/repo name containing "visibility" leak into 403 wording classification', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'visibility-org',
    'visibility-repo',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        throw nodeExecFileShapedGhError(
          'visibility-org',
          'visibility-repo',
          900,
          'secondaryRateLimit403',
        );
      },
    }),
  );
  await assert.rejects(
    () => port.getWorkItemForTraversalAsync(900),
    /secondary rate limit/,
  );
  assert.equal(calls, 3);
});

// ---------------------------------------------------------------------------
// listWorkItemSubIssueNodesAsync (#2266)
// ---------------------------------------------------------------------------

test('listWorkItemSubIssueNodesAsync retries once past a transient GraphQL failure, then succeeds', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        if (calls === 1) {
          return '{"data": {"repository": {"issue": {"sub';
        }
        return JSON.stringify({
          data: {
            repository: {
              issue: {
                subIssues: {
                  nodes: [{ number: 701 }],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        });
      },
    }),
  );
  const result = await port.listWorkItemSubIssueNodesAsync(700);
  assert.deepEqual(result, [{ number: 701 }]);
  assert.equal(calls, 2);
});

test('listWorkItemSubIssueNodesAsync rethrows after exhausting bounded attempts on a persistent failure', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        throw new Error('rate limited (simulated persistent failure)');
      },
    }),
  );
  await assert.rejects(
    () => port.listWorkItemSubIssueNodesAsync(700),
    /rate limited/,
  );
  assert.equal(calls, 3);
});

test('listWorkItemSubIssueNodesAsync throws when the subIssues connection is missing', async () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () =>
        JSON.stringify({ data: { repository: { issue: {} } } }),
    }),
  );
  await assert.rejects(
    () => port.listWorkItemSubIssueNodesAsync(700),
    /subIssues connection missing/,
  );
});

test('listWorkItemSubIssueNodesAsync throws on a truncated page (hasNextPage, no endCursor)', async () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () =>
        JSON.stringify({
          data: {
            repository: {
              issue: {
                subIssues: {
                  nodes: [],
                  pageInfo: { hasNextPage: true, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  await assert.rejects(
    () => port.listWorkItemSubIssueNodesAsync(700),
    /pagination cursor missing/,
  );
});

// ---------------------------------------------------------------------------
// listWorkItemCommentsWithRetryAsync (#2266)
// ---------------------------------------------------------------------------

function restHttpPage(body: unknown, link?: string): string {
  const linkLine = link === undefined ? '' : `link: ${link}\r\n`;
  return `HTTP/2.0 200 OK\r\n${linkLine}\r\n${JSON.stringify(body)}`;
}

test('listWorkItemCommentsWithRetryAsync retries once past a transient page-fetch failure, then succeeds', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        calls += 1;
        if (calls === 1) {
          return '[{"body": "trunca';
        }
        return restHttpPage([
          {
            body: 'hello',
            created_at: '2026-01-01T00:00:00Z',
            user: { login: 'kurone-kito' },
          },
        ]);
      },
    }),
  );
  const result = await port.listWorkItemCommentsWithRetryAsync(900);
  assert.deepEqual(result, [
    {
      body: 'hello',
      created_at: '2026-01-01T00:00:00Z',
      user: { login: 'kurone-kito' },
    },
  ]);
  assert.equal(calls, 2);
});

// ---------------------------------------------------------------------------
// listWorkItemComments / listWorkItemCommentsWithRetryAsync:
// includeEditState opt-in (#3246) -- lastEditedAt's three-state contract.
// ---------------------------------------------------------------------------

function graphqlNodesLastEditedAtBody(
  entries: { id: string; lastEditedAt: unknown }[],
): string {
  return JSON.stringify({ data: { nodes: entries } });
}

function graphqlWorkItemCommentsPage(input: {
  side?: 'issue' | 'pullRequest';
  nodes: unknown[];
  hasNextPage?: boolean;
  endCursor?: string | null;
}): string {
  const side = input.side ?? 'issue';
  const other = side === 'issue' ? 'pullRequest' : 'issue';
  return JSON.stringify({
    data: {
      repository: {
        [side]: {
          comments: {
            nodes: input.nodes,
            pageInfo: {
              hasNextPage: input.hasNextPage ?? false,
              endCursor: input.endCursor ?? null,
            },
          },
        },
        [other]: null,
      },
    },
  });
}

function workItemCommentNode(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    id: 'IC_1',
    databaseId: 1,
    body: 'hi',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    lastEditedAt: null,
    author: { login: 'kurone-kito', __typename: 'User' },
    ...overrides,
  };
}

test('listWorkItemComments: a call that does not ask for edit state leaves lastEditedAt undefined, even when updated_at differs from created_at (#3246)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => [
        {
          id: 1,
          node_id: 'IC_1',
          body: 'hi',
          created_at: '2026-01-01T00:00:00Z',
          // Simulates the GitHub minimizeComment shape (#3173): updated_at
          // moved, but that must never be read as evidence of an edit --
          // and this REST-only read never even resolves lastEditedAt.
          updated_at: '2026-01-05T00:00:00Z',
          user: { login: 'kurone-kito' },
        },
      ],
      ghText: () => {
        throw new Error('ghText must not be called without includeEditState');
      },
    }),
  );
  const result = port.listWorkItemComments(900);
  assert.equal(result.length, 1);
  assert.equal(Object.hasOwn(result[0], 'lastEditedAt'), false);
  assert.equal(result[0].updatedAt, '2026-01-05T00:00:00Z');
});

test('listWorkItemComments: includeEditState maps a stubbed GraphQL null lastEditedAt to null', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        throw new Error('REST must not be consulted');
      },
      ghText: () =>
        graphqlWorkItemCommentsPage({
          nodes: [workItemCommentNode({ lastEditedAt: null })],
        }),
    }),
  );
  const result = port.listWorkItemComments(900, { includeEditState: true });
  assert.equal(result[0].lastEditedAt, null);
  assert.equal(result[0].id, 1);
  assert.equal(result[0].nodeId, 'IC_1');
});

test('listWorkItemComments: includeEditState maps a stubbed GraphQL timestamp lastEditedAt to that timestamp', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        throw new Error('REST must not be consulted');
      },
      ghText: () =>
        graphqlWorkItemCommentsPage({
          nodes: [
            workItemCommentNode({
              updatedAt: '2026-01-01T00:05:00Z',
              lastEditedAt: '2026-01-01T00:05:00Z',
            }),
          ],
        }),
    }),
  );
  const result = port.listWorkItemComments(900, { includeEditState: true });
  assert.equal(result[0].lastEditedAt, '2026-01-01T00:05:00Z');
  assert.equal(result[0].updatedAt, '2026-01-01T00:05:00Z');
});

test('listWorkItemComments: includeEditState throws on a GraphQL capability error and does not call REST', () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        throw new Error('REST must not be consulted');
      },
      ghText: () => {
        calls += 1;
        return JSON.stringify({
          errors: [
            {
              message:
                "Field 'lastEditedAt' doesn't exist on type 'IssueComment'",
            },
          ],
        });
      },
    }),
  );
  assert.throws(() =>
    port.listWorkItemComments(900, { includeEditState: true }),
  );
  assert.equal(calls, 1);
});

test('listWorkItemComments: includeEditState throws when a comment node is missing its id', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        graphqlWorkItemCommentsPage({
          nodes: [workItemCommentNode({ id: '' })],
        }),
    }),
  );
  assert.throws(() =>
    port.listWorkItemComments(900, { includeEditState: true }),
  );
});

test('listWorkItemComments: includeEditState reads 300 comments as three GraphQL pages (#3590)', () => {
  const calls: string[][] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        throw new Error('REST must not be consulted');
      },
      ghText: (args) => {
        calls.push(args);
        const cursor = args
          .find((arg) => arg.startsWith('cursor='))
          ?.slice('cursor='.length);
        const page = cursor === 'c2' ? 2 : cursor === 'c3' ? 3 : 1;
        const start = (page - 1) * 100;
        const nodes = Array.from({ length: 100 }, (_, index) =>
          workItemCommentNode({
            id: `IC_${start + index}`,
            databaseId: start + index + 1,
            body: `c${start + index}`,
          }),
        );
        return graphqlWorkItemCommentsPage({
          nodes,
          hasNextPage: page < 3,
          endCursor: page === 1 ? 'c2' : page === 2 ? 'c3' : null,
        });
      },
    }),
  );
  const result = port.listWorkItemComments(900, { includeEditState: true });
  assert.equal(calls.length, 3);
  assert.ok(calls.every((args) => args[1] === 'graphql'));
  assert.match(calls[0].join('\n'), /issue\(number:\$number\)/);
  assert.doesNotMatch(calls[0].join('\n'), /pullRequest\(number:\$number\)/);
  assert.equal(result.length, 300);
  assert.equal(result[0]?.id, 1);
  assert.equal(result[299]?.id, 300);
  assert.equal(result[299]?.nodeId, 'IC_299');
  assert.equal(result[299]?.lastEditedAt, null);
});

test('listWorkItemComments: includeEditState normalizes GitHub Actions bot login variants (#3590)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        graphqlWorkItemCommentsPage({
          nodes: [
            workItemCommentNode({
              id: 'IC_actions',
              databaseId: 1,
              author: { login: 'github-actions', __typename: 'Bot' },
            }),
            workItemCommentNode({
              id: 'IC_actions_suffixed',
              databaseId: 2,
              author: { login: 'github-actions[bot]', __typename: 'Bot' },
            }),
            workItemCommentNode({
              id: 'IC_user',
              databaseId: 3,
              author: { login: 'github-actions', __typename: 'User' },
            }),
          ],
        }),
    }),
  );
  const result = port.listWorkItemComments(900, { includeEditState: true });
  assert.deepEqual(
    result.map((comment) => comment.authorLogin),
    ['github-actions[bot]', 'github-actions[bot]', 'github-actions'],
  );
});

test('listWorkItemComments: a pull request number survives the issue-side resolve error (#3590)', () => {
  const calls: string[][] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        calls.push(args);
        const query = args.join('\n');
        if (query.includes('issue(number:$number)')) {
          throw new Error(
            'gh: Could not resolve to an Issue with the number of 900.',
          );
        }
        return graphqlWorkItemCommentsPage({
          side: 'pullRequest',
          nodes: [
            workItemCommentNode({
              id: 'IC_pr',
              databaseId: 7,
              body: 'on the pr',
            }),
          ],
        });
      },
    }),
  );
  const result = port.listWorkItemComments(900, { includeEditState: true });
  assert.equal(result[0]?.body, 'on the pr');
  assert.equal(calls.length, 2);
  assert.match(calls[1]?.join('\n') ?? '', /pullRequest\(number:\$number\)/);
});

test('listWorkItemComments: a schema error does not continue to the pull request query (#3590)', () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        calls += 1;
        return JSON.stringify({
          errors: [
            {
              message:
                "Field 'lastEditedAt' doesn't exist on type 'IssueComment'",
            },
          ],
        });
      },
    }),
  );
  assert.throws(() =>
    port.listWorkItemComments(900, { includeEditState: true }),
  );
  assert.equal(calls, 1);
});

test('listWorkItemComments: includeEditState reads pull request comments when the issue side is null (#3590)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        graphqlWorkItemCommentsPage({
          side: 'pullRequest',
          nodes: [
            workItemCommentNode({
              id: 'IC_pr',
              databaseId: 7,
              body: 'on the pr',
            }),
          ],
        }),
    }),
  );
  const result = port.listWorkItemComments(900, { includeEditState: true });
  assert.equal(result[0]?.id, 7);
  assert.equal(result[0]?.body, 'on the pr');
});

test('listWorkItemComments: includeEditState fails closed on a non-object row and an omitted lastEditedAt (#3590)', () => {
  const malformed = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => graphqlWorkItemCommentsPage({ nodes: [null] }),
    }),
  );
  assert.throws(() =>
    malformed.listWorkItemComments(900, { includeEditState: true }),
  );
  const omitted = workItemCommentNode();
  delete omitted.lastEditedAt;
  const missingEdit = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => graphqlWorkItemCommentsPage({ nodes: [omitted] }),
    }),
  );
  assert.throws(() =>
    missingEdit.listWorkItemComments(900, { includeEditState: true }),
  );
});

test('listWorkItemComments: plain REST requests per_page=100 and paginates by Link (#3590)', () => {
  let captured: { path?: string; paginate?: boolean } = {};
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: (path, options) => {
        captured = {
          path,
          paginate: (options as { paginate?: boolean } | undefined)?.paginate,
        };
        return [
          {
            id: 1,
            node_id: 'IC_1',
            body: 'hi',
            created_at: '2026-01-01T00:00:00Z',
            updated_at: '2026-01-01T00:00:00Z',
            user: { login: 'kurone-kito' },
          },
        ];
      },
    }),
  );
  const result = port.listWorkItemComments(900);
  assert.match(captured.path ?? '', /comments\?per_page=100$/);
  assert.equal(captured.paginate, true);
  assert.equal(result[0]?.lastEditedAt, undefined);
});

test('listWorkItemCommentsWithRetryAsync: a call that does not ask for edit state leaves last_edited_at absent (#3246)', async () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        restHttpPage([
          {
            id: 1,
            node_id: 'IC_1',
            body: 'hi',
            created_at: '2026-01-01T00:00:00Z',
            user: { login: 'kurone-kito' },
          },
        ]),
    }),
  );
  const result = (await port.listWorkItemCommentsWithRetryAsync(900)) as Record<
    string,
    unknown
  >[];
  assert.equal(Object.hasOwn(result[0], 'last_edited_at'), false);
});

test('listWorkItemCommentsWithRetryAsync: includeEditState maps the GraphQL page onto REST rows', async () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        throw new Error('REST must not be consulted');
      },
      ghText: () =>
        graphqlWorkItemCommentsPage({
          nodes: [workItemCommentNode({ lastEditedAt: null })],
        }),
    }),
  );
  const result = (await port.listWorkItemCommentsWithRetryAsync(900, {
    includeEditState: true,
  })) as Record<string, unknown>[];
  assert.equal(result[0].last_edited_at, null);
  assert.equal(result[0].node_id, 'IC_1');
  assert.deepEqual(result[0].user, { login: 'kurone-kito' });
});

test('listWorkItemCommentsWithRetryAsync: a GraphQL capability error is not retried (#3590)', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        calls += 1;
        return JSON.stringify({
          errors: [
            {
              message:
                "Field 'lastEditedAt' doesn't exist on type 'IssueComment'",
            },
          ],
        });
      },
    }),
  );
  await assert.rejects(() =>
    port.listWorkItemCommentsWithRetryAsync(900, { includeEditState: true }),
  );
  assert.equal(calls, 1);
});

test('listWorkItemCommentsWithRetryAsync: a full page with no Link next is not followed by an empty probe (#3590)', async () => {
  let calls = 0;
  const rows = Array.from({ length: 100 }, (_, index) => ({ id: index + 1 }));
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        calls += 1;
        assert.ok(
          args.some((arg) => String(arg).includes('per_page=100')),
          'REST page must request per_page=100',
        );
        return restHttpPage(
          rows,
          '<https://api.github.com/comments?page=1>; rel="prev"',
        );
      },
    }),
  );
  const result = await port.listWorkItemCommentsWithRetryAsync(900);
  assert.equal(calls, 1);
  assert.equal(result.length, 100);
});

test('listWorkItemCommentsWithRetryAsync: Link next is followed and a terminal page stops the walk (#3590)', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        calls += 1;
        if (calls === 1) {
          return restHttpPage(
            Array.from({ length: 100 }, (_, index) => ({ id: index + 1 })),
            '<https://api.github.com/comments?page=2>; rel="next"',
          );
        }
        if (calls === 2) {
          return restHttpPage([{ id: 101 }]);
        }
        throw new Error('speculative empty page');
      },
    }),
  );
  const result = await port.listWorkItemCommentsWithRetryAsync(900);
  assert.equal(calls, 2);
  assert.equal(result.length, 101);
});

test('fetchLastEditedAtByNodeId: chunks a 101-id batch into two requests of 100 and 1 (C1 review)', () => {
  const nodeIds = Array.from({ length: 101 }, (_, i) => `IC_${i}`);
  const calls: string[][] = [];
  const ghTextStub = (args: string[]): string => {
    calls.push(args);
    const idArgs = args.filter((arg) => arg.startsWith('ids[]='));
    return graphqlNodesLastEditedAtBody(
      idArgs.map((arg) => ({
        id: arg.slice('ids[]='.length),
        lastEditedAt: null,
      })),
    );
  };
  const result = fetchLastEditedAtByNodeId(
    ghTextStub as unknown as typeof import('../src/scripts/gh-exec.mts').ghText,
    nodeIds,
  );
  assert.equal(calls.length, 2, 'expected exactly two chunked requests');
  assert.equal(
    calls[0].filter((arg) => arg.startsWith('ids[]=')).length,
    100,
    'first request carries 100 ids',
  );
  assert.equal(
    calls[1].filter((arg) => arg.startsWith('ids[]=')).length,
    1,
    'second request carries the remaining 1 id',
  );
  assert.equal(result.size, 101);
  for (const id of nodeIds) {
    assert.equal(
      result.get(id),
      null,
      `missing/incorrect resolution for ${id}`,
    );
  }
});

test('fetchLastEditedAtByNodeId: an empty id list makes no request', () => {
  const ghTextStub = (): string => {
    throw new Error('ghText must not be called for an empty id list');
  };
  const result = fetchLastEditedAtByNodeId(
    ghTextStub as unknown as typeof import('../src/scripts/gh-exec.mts').ghText,
    [],
  );
  assert.equal(result.size, 0);
});

// #5016: a transient gateway error on one chunk's `gh api graphql` call is
// retried (up to three attempts per chunk); every other failure is not.
type FetchGhTextStub = typeof import('../src/scripts/gh-exec.mts').ghText;

const LAST_EDITED_AT_FIXTURE = '2026-10-27T00:00:00Z';

/** A failed `gh` call whose stderr carries `stderrLine` and whose message is
 * `message`, so each attempt can be told apart by its own message. */
function ghFailure(
  message: string,
  stderrLine: string,
): Error & { stderr: string } {
  return Object.assign(new Error(message), { stderr: stderrLine });
}

/** A `ghText` stub that plays `script` in call order: a string throws that
 * line as gh's stderr, `null` answers with a successful body for the ids that
 * call requested. Counts its own calls. */
function scriptedLastEditedAtGhText(script: (string | null)[]): {
  stub: FetchGhTextStub;
  calls: () => number;
} {
  let index = 0;
  const stub = (args: string[]): string => {
    if (index >= script.length) {
      throw new Error('ghText called more times than scripted');
    }
    const step = script[index];
    index += 1;
    if (step !== null) {
      throw ghFailure('gh failed', step);
    }
    const ids = args
      .filter((arg) => arg.startsWith('ids[]='))
      .map((arg) => arg.slice('ids[]='.length));
    return graphqlNodesLastEditedAtBody(
      ids.map((id) => ({ id, lastEditedAt: LAST_EDITED_AT_FIXTURE })),
    );
  };
  return {
    stub: stub as unknown as FetchGhTextStub,
    calls: () => index,
  };
}

test('fetchLastEditedAtByNodeId: retries a transient gh: HTTP 504 once and then returns the map (#5016)', () => {
  const { stub, calls } = scriptedLastEditedAtGhText(['gh: HTTP 504', null]);
  const result = fetchLastEditedAtByNodeId(stub, ['IC_1', 'IC_2']);
  assert.equal(calls(), 2, 'one failed attempt, then one successful attempt');
  assert.equal(result.get('IC_1'), LAST_EDITED_AT_FIXTURE);
  assert.equal(result.get('IC_2'), LAST_EDITED_AT_FIXTURE);
  assert.equal(result.size, 2);
});

test('fetchLastEditedAtByNodeId: gives up after three transient gh: HTTP 503 attempts and rethrows the last error (#5016)', () => {
  let calls = 0;
  const stub = (() => {
    calls += 1;
    throw ghFailure(`attempt ${calls}`, 'gh: HTTP 503');
  }) as unknown as FetchGhTextStub;
  assert.throws(
    () => fetchLastEditedAtByNodeId(stub, ['IC_1']),
    (error: unknown) => error instanceof Error && error.message === 'attempt 3',
  );
  assert.equal(calls, 3, 'exactly three attempts before the audit fails');
});

test('fetchLastEditedAtByNodeId: a gh: HTTP 404 makes exactly one call and throws (#5016)', () => {
  const { stub, calls } = scriptedLastEditedAtGhText(['gh: HTTP 404', null]);
  assert.throws(
    () => fetchLastEditedAtByNodeId(stub, ['IC_1']),
    (error: unknown) => error instanceof Error && error.message === 'gh failed',
  );
  assert.equal(calls(), 1, 'a 4xx is never retried');
});

test('fetchLastEditedAtByNodeId: a failure with no HTTP status makes exactly one call and throws (#5016)', () => {
  const { stub, calls } = scriptedLastEditedAtGhText(['spawn ETIMEDOUT', null]);
  assert.throws(
    () => fetchLastEditedAtByNodeId(stub, ['IC_1']),
    (error: unknown) => error instanceof Error && error.message === 'gh failed',
  );
  assert.equal(
    calls(),
    1,
    'a failure with no derivable status is never retried',
  );
});

test('fetchLastEditedAtByNodeId: a missing node still throws the malformed-node message on the first attempt (#5016)', () => {
  let calls = 0;
  const stub = (() => {
    calls += 1;
    return graphqlNodesLastEditedAtBody([
      { id: 'IC_OTHER', lastEditedAt: null },
    ]);
  }) as unknown as FetchGhTextStub;
  assert.throws(
    () => fetchLastEditedAtByNodeId(stub, ['IC_1']),
    (error: unknown) =>
      error instanceof Error &&
      error.message ===
        'fetchLastEditedAtByNodeId: node IC_1 missing or mismatched in response',
  );
  assert.equal(calls, 1, 'a malformed response is not retried');
});

test('fetchLastEditedAtByNodeId: a GraphQL error payload is not retried (#5016)', () => {
  let calls = 0;
  const stub = (() => {
    calls += 1;
    return JSON.stringify({ errors: [{ message: 'Something went wrong' }] });
  }) as unknown as FetchGhTextStub;
  assert.throws(
    () => fetchLastEditedAtByNodeId(stub, ['IC_1']),
    (error: unknown) =>
      error instanceof Error &&
      error.message ===
        'fetchLastEditedAtByNodeId failed: Something went wrong',
  );
  assert.equal(calls, 1, 'a GraphQL error payload is not retried');
});

test('fetchLastEditedAtByNodeId: the three-attempt budget resets for each chunk (#5016)', () => {
  const nodeIds = Array.from({ length: 101 }, (_, i) => `IC_${i}`);
  // Chunk 1 (100 ids) fails twice with 504 and succeeds on its third attempt;
  // chunk 2 (1 id) fails once with 503 and succeeds on its second. A budget
  // shared across chunks would stop at the fourth call.
  const { stub, calls } = scriptedLastEditedAtGhText([
    'gh: HTTP 504',
    'gh: HTTP 504',
    null,
    'gh: HTTP 503',
    null,
  ]);
  const result = fetchLastEditedAtByNodeId(stub, nodeIds);
  assert.equal(calls(), 5, 'three attempts for chunk 1, two for chunk 2');
  assert.equal(result.size, 101);
  for (const id of nodeIds) {
    assert.equal(result.get(id), LAST_EDITED_AT_FIXTURE);
  }
});

// ---------------------------------------------------------------------------
// #3269: getReviewThreadCommentUserContentEdits /
// fetchReviewThreadCommentUserContentEdits.
// ---------------------------------------------------------------------------

test('getReviewThreadCommentUserContentEdits: selects editedAt, diff, editor, deletedAt and maps totalCount (#3269)', () => {
  let capturedQuery: string | undefined;
  let capturedIds: string[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedQuery = args.find((arg) => arg.startsWith('query=query($ids'));
        capturedIds = args
          .filter((arg) => arg.startsWith('ids[]='))
          .map((arg) => arg.slice('ids[]='.length));
        return JSON.stringify({
          data: {
            nodes: [
              {
                id: 'PRRC_1',
                userContentEdits: {
                  totalCount: 2,
                  nodes: [
                    {
                      editedAt: '2026-09-20T07:17:38Z',
                      diff: 'body after the edit',
                      editor: { login: 'coderabbitai' },
                      deletedAt: null,
                    },
                    {
                      editedAt: '2026-09-20T05:37:59Z',
                      diff: 'body at creation',
                      editor: { login: 'coderabbitai' },
                      deletedAt: null,
                    },
                  ],
                },
              },
            ],
          },
        });
      },
    }),
  );
  const result = port.getReviewThreadCommentUserContentEdits(['PRRC_1']);
  assert.match(
    capturedQuery ?? '',
    /editedAt diff editor \{ login \} deletedAt/,
  );
  assert.match(capturedQuery ?? '', /\.\.\. on PullRequestReviewComment/);
  assert.deepEqual(capturedIds, ['PRRC_1']);
  assert.deepEqual(result, [
    {
      commentId: 'PRRC_1',
      totalCount: 2,
      edits: [
        {
          editedAt: '2026-09-20T07:17:38Z',
          diff: 'body after the edit',
          editorLogin: 'coderabbitai',
          deletedAt: null,
        },
        {
          editedAt: '2026-09-20T05:37:59Z',
          diff: 'body at creation',
          editorLogin: 'coderabbitai',
          deletedAt: null,
        },
      ],
    },
  ]);
});

test('getReviewThreadCommentUserContentEdits: an incomplete history reports totalCount above edits.length verbatim, never truncated or padded (#3269)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            nodes: [
              {
                id: 'PRRC_incomplete',
                userContentEdits: {
                  totalCount: 25,
                  nodes: [
                    {
                      editedAt: '2026-09-20T07:17:38Z',
                      diff: 'newest fetched revision',
                      editor: { login: 'coderabbitai' },
                      deletedAt: null,
                    },
                  ],
                },
              },
            ],
          },
        }),
    }),
  );
  const result = port.getReviewThreadCommentUserContentEdits([
    'PRRC_incomplete',
  ]);
  assert.equal(result[0].totalCount, 25);
  assert.equal(result[0].edits.length, 1);
});

test('getReviewThreadCommentUserContentEdits: throws when a revision is missing the deletedAt key entirely (Copilot review, PR #3430)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            nodes: [
              {
                id: 'PRRC_missing_key',
                userContentEdits: {
                  totalCount: 1,
                  nodes: [
                    {
                      editedAt: '2026-09-20T07:17:38Z',
                      diff: 'body',
                      editor: { login: 'coderabbitai' },
                      // deletedAt key entirely absent.
                    },
                  ],
                },
              },
            ],
          },
        }),
    }),
  );
  assert.throws(
    () => port.getReviewThreadCommentUserContentEdits(['PRRC_missing_key']),
    /malformed userContentEdits entry/,
  );
});

test('getReviewThreadCommentUserContentEdits: throws when deletedAt is present but neither null nor a string (Copilot review, PR #3430, round 2)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            nodes: [
              {
                id: 'PRRC_wrong_type',
                userContentEdits: {
                  totalCount: 1,
                  nodes: [
                    {
                      editedAt: '2026-09-20T07:17:38Z',
                      diff: 'body',
                      editor: { login: 'coderabbitai' },
                      // A malformed/partial response could plausibly
                      // return something other than null/string here --
                      // a number, an object, or a boolean -- for a
                      // present key. This must never be silently
                      // coerced to the same `null` a genuine "not
                      // deleted" answer produces.
                      deletedAt: 12345,
                    },
                  ],
                },
              },
            ],
          },
        }),
    }),
  );
  assert.throws(
    () => port.getReviewThreadCommentUserContentEdits(['PRRC_wrong_type']),
    /non-string, non-null deletedAt/,
  );
});

test('fetchReviewThreadCommentUserContentEdits: chunks a 101-id batch into two requests of 100 and 1', () => {
  const nodeIds = Array.from({ length: 101 }, (_, i) => `PRRC_${i}`);
  const calls: string[][] = [];
  const ghTextStub = (args: string[]): string => {
    calls.push(args);
    const idArgs = args.filter((arg) => arg.startsWith('ids[]='));
    return JSON.stringify({
      data: {
        nodes: idArgs.map((arg) => ({
          id: arg.slice('ids[]='.length),
          userContentEdits: { totalCount: 0, nodes: [] },
        })),
      },
    });
  };
  const result = fetchReviewThreadCommentUserContentEdits(
    ghTextStub as unknown as typeof import('../src/scripts/gh-exec.mts').ghText,
    nodeIds,
  );
  assert.equal(calls.length, 2, 'expected exactly two chunked requests');
  assert.equal(
    calls[0].filter((arg) => arg.startsWith('ids[]=')).length,
    100,
    'first request carries 100 ids',
  );
  assert.equal(
    calls[1].filter((arg) => arg.startsWith('ids[]=')).length,
    1,
    'second request carries the remaining 1 id',
  );
  assert.equal(result.length, 101);
  for (const entry of result) {
    assert.deepEqual(entry.edits, []);
    assert.equal(entry.totalCount, 0);
  }
});

test('fetchReviewThreadCommentUserContentEdits: an empty id list makes no request', () => {
  const ghTextStub = (): string => {
    throw new Error('ghText must not be called for an empty id list');
  };
  const result = fetchReviewThreadCommentUserContentEdits(
    ghTextStub as unknown as typeof import('../src/scripts/gh-exec.mts').ghText,
    [],
  );
  assert.deepEqual(result, []);
});

// ---------------------------------------------------------------------------
// searchOpenWorkItems (#2266): discover-roadmap-graph.mts's
// buildSearchIssuesRunner, previously never directly tested (only exercised
// through live production wiring) -- net-new coverage.
// ---------------------------------------------------------------------------

test('searchOpenWorkItems builds the label-search args and returns the raw array', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return JSON.stringify([{ number: 5 }]);
      },
    }),
  );
  const result = port.searchOpenWorkItems({
    label: 'roadmap',
    fields: ['number'],
    limit: 1000,
  });
  assert.deepEqual(result, [{ number: 5 }]);
  assert.deepEqual(capturedArgs, [
    'search',
    'issues',
    '--repo',
    'o/r',
    '--state',
    'open',
    '--limit',
    '1000',
    '--json',
    'number',
    '--label',
    'roadmap',
  ]);
});

test('searchOpenWorkItems builds the body-marker-search args', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return '[]';
      },
    }),
  );
  port.searchOpenWorkItems({
    matchBody: 'idd-skill-roadmap-id',
    fields: ['number', 'body'],
    limit: 1000,
  });
  assert.deepEqual(capturedArgs, [
    'search',
    'issues',
    '--repo',
    'o/r',
    '--state',
    'open',
    '--limit',
    '1000',
    '--json',
    'number,body',
    '--match',
    'body',
    'idd-skill-roadmap-id',
  ]);
});

test('searchOpenWorkItems keeps mapping empty output, null, and a non-array to an empty list when not strict', () => {
  for (const output of ['', 'null', '{"message":"API rate limit exceeded"}']) {
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghText: () => output }),
    );
    assert.deepEqual(
      port.searchOpenWorkItems({ fields: ['number'], limit: 1000 }),
      [],
      output,
    );
  }
});

test('searchOpenWorkItems strict returns a JSON array, including an empty one, unchanged (#3624)', () => {
  for (const [output, expected] of [
    ['[]', []],
    ['[{"number":5}]', [{ number: 5 }]],
  ] as const) {
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghText: () => output }),
    );
    assert.deepEqual(
      port.searchOpenWorkItems({
        fields: ['number'],
        limit: 1000,
        strict: true,
      }),
      expected,
    );
  }
});

test('searchOpenWorkItems strict throws on empty output, null, a non-array response, and unparseable output instead of returning no hits (#3624)', () => {
  for (const output of [
    '',
    '   ',
    'null',
    '{"message":"API rate limit exceeded"}',
    'not json',
  ]) {
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghText: () => output }),
    );
    assert.throws(
      () =>
        port.searchOpenWorkItems({
          fields: ['number'],
          limit: 1000,
          strict: true,
        }),
      Error,
      JSON.stringify(output),
    );
  }
});

test('searchOpenWorkItems strict raises the output buffer above the 1 MiB default; a lenient search keeps the default (#3624)', () => {
  const seen: (number | undefined)[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (_args, options) => {
        seen.push(options?.maxBuffer);
        return '[]';
      },
    }),
  );
  port.searchOpenWorkItems({ fields: ['number'], limit: 1000 });
  port.searchOpenWorkItems({ fields: ['number'], limit: 1000, strict: true });
  assert.equal(seen[0], undefined, 'lenient search leaves maxBuffer alone');
  assert.ok(
    typeof seen[1] === 'number' && seen[1] > 1024 * 1024,
    `strict search must lift the 1 MiB default, got ${String(seen[1])}`,
  );
});

test('searchOpenWorkItems strict lets a gh failure propagate instead of reading it as no hits (#3624)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        throw new Error('gh: HTTP 403: API rate limit exceeded');
      },
    }),
  );
  assert.throws(
    () =>
      port.searchOpenWorkItems({
        fields: ['number'],
        limit: 1000,
        strict: true,
      }),
    /API rate limit exceeded/,
  );
});

// ---------------------------------------------------------------------------
// #2267 additions below.
// ---------------------------------------------------------------------------

test('listChangeRequestReviewThreadCommentIds walks outer thread pages AND inner per-thread comment continuation', () => {
  const outerPages = [
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'thread-1',
                  isResolved: false,
                  comments: {
                    nodes: [{ databaseId: 101 }],
                    pageInfo: { hasNextPage: true, endCursor: 'c-101' },
                  },
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: 'outer-1' },
            },
          },
        },
      },
    }),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'thread-2',
                  isResolved: true,
                  comments: {
                    nodes: [{ databaseId: 201 }],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
    }),
  ];
  const continuationPage = JSON.stringify({
    data: {
      node: {
        comments: {
          nodes: [{ databaseId: 102 }],
          pageInfo: { hasNextPage: false, endCursor: null },
        },
      },
    },
  });
  const calls: string[][] = [];
  let outerCall = 0;
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: (args) => {
        calls.push(args);
        if (args.some((arg) => arg.startsWith('query=query($id:ID!'))) {
          return continuationPage;
        }
        const page = outerPages[outerCall];
        outerCall += 1;
        return page;
      },
    }),
  );
  assert.deepEqual(port.listChangeRequestReviewThreadCommentIds(7), [
    { threadId: 'thread-1', isResolved: false, commentDatabaseIds: [101, 102] },
    { threadId: 'thread-2', isResolved: true, commentDatabaseIds: [201] },
  ]);
  // Call order: outer page 1 (thread-1) -> thread-1's comment continuation
  // (issued immediately while processing that node, before the outer loop
  // moves on) -> outer page 2 (thread-2).
  assert.equal(calls.length, 3);
  assert.ok(calls[1].some((arg) => arg === 'id=thread-1'));
  assert.ok(calls[1].some((arg) => arg === 'cursor=c-101'));
});

test('listChangeRequestReviewThreadsWithComments and listChangeRequestReviewThreadsExtended select distinct comment fragments', () => {
  const capturedQueries: string[] = [];
  const singlePage = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [
              {
                id: 't1',
                isResolved: true,
                resolvedBy: { login: 'resolver-user' },
                path: 'src/foo.mts',
                comments: {
                  nodes: [
                    {
                      // #3269: proves the comment's own node id is
                      // selected and mapped, not merely tolerated when
                      // absent.
                      id: 'PRRC_1',
                      body: 'hello',
                      url: 'https://example.invalid/c/1',
                      createdAt: '2026-01-01T00:00:00Z',
                      updatedAt: '2026-01-01T00:00:00Z',
                      // #3246: proves the field is selected and mapped,
                      // not merely tolerated when absent.
                      lastEditedAt: '2026-01-01T00:05:00Z',
                      author: { login: 'reviewer' },
                      pullRequestReview: { id: 'PRR_1' },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  });
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: (args) => {
        const queryArg = args.find((arg) =>
          arg.startsWith('query=query($owner'),
        );
        if (queryArg) capturedQueries.push(queryArg);
        return singlePage;
      },
    }),
  );
  assert.deepEqual(port.listChangeRequestReviewThreadsWithComments(7), [
    {
      id: 't1',
      isResolved: true,
      resolvedByLogin: 'resolver-user',
      comments: [
        {
          id: 'PRRC_1',
          body: 'hello',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          authorLogin: 'reviewer',
          pullRequestReviewId: 'PRR_1',
          lastEditedAt: '2026-01-01T00:05:00Z',
        },
      ],
    },
  ]);
  assert.deepEqual(port.listChangeRequestReviewThreadsExtended(7), [
    {
      isResolved: true,
      path: 'src/foo.mts',
      comments: [
        {
          body: 'hello',
          url: 'https://example.invalid/c/1',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          authorLogin: 'reviewer',
          lastEditedAt: '2026-01-01T00:05:00Z',
        },
      ],
    },
  ]);
  assert.equal(capturedQueries.length, 2);
  assert.notEqual(capturedQueries[0], capturedQueries[1]);
  assert.match(capturedQueries[0], /pullRequestReview \{ id \}/);
  assert.doesNotMatch(capturedQueries[1], /pullRequestReview/);
});

test('review thread reads select resolvedBy and map its login', () => {
  const capturedQueries: string[] = [];
  const comment = (id: string) => ({
    id,
    body: 'body',
    createdAt: '2026-01-01T00:00:00Z',
    updatedAt: '2026-01-01T00:00:00Z',
    author: { login: 'reviewer', __typename: 'User' },
    pullRequestReview: { id: 'PRR_1' },
    lastEditedAt: null,
  });
  const thread = (id: string, extra: Record<string, unknown>) => ({
    id,
    isResolved: true,
    ...extra,
    comments: {
      nodes: [comment(`PRRC_${id}`)],
      pageInfo: { hasNextPage: false, endCursor: null },
    },
  });
  const singlePage = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [
              thread('t-copilot', { resolvedBy: { login: 'Copilot' } }),
              thread('t-null', { resolvedBy: null }),
              // No `resolvedBy` key at all (an unresolved thread, or a payload
              // that omits the field).
              thread('t-absent', {}),
              // A login that is not a non-empty string is no resolver.
              thread('t-empty', { resolvedBy: { login: '' } }),
              thread('t-number', { resolvedBy: { login: 42 } }),
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  });
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        const queryArg = args.find((arg) =>
          arg.startsWith('query=query($owner'),
        );
        if (queryArg) capturedQueries.push(queryArg);
        return singlePage;
      },
    }),
  );
  const expectedLogins = [
    ['t-copilot', 'Copilot'],
    ['t-null', null],
    ['t-absent', null],
    ['t-empty', null],
    ['t-number', null],
  ];
  assert.deepEqual(
    port
      .listChangeRequestReviewThreadsWithComments(7)
      .map((node) => [node.id, node.resolvedByLogin]),
    expectedLogins,
  );
  assert.deepEqual(
    port
      .listChangeRequestReviewThreadsWithAuthorType(7)
      .map((node) => [node.id, node.resolvedByLogin]),
    expectedLogins,
  );
  assert.equal(capturedQueries.length, 2);
  for (const query of capturedQueries) {
    assert.match(query, /resolvedBy \{ login \}/);
  }
});

test('listBranchRules resolves not-found on a 404 and rethrows any other failure', () => {
  const notFoundPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        const error = new Error('HTTP 404') as Error & { stderr?: string };
        error.stderr = 'gh: Not Found (HTTP 404)';
        throw error;
      },
    }),
  );
  assert.deepEqual(notFoundPort.listBranchRules('o', 'r', 'main'), {
    outcome: 'not-found',
  });

  const failurePort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        const error = new Error('boom') as Error & { stderr?: string };
        error.stderr = 'gh: Forbidden (HTTP 403)';
        throw error;
      },
    }),
  );
  assert.throws(() => failurePort.listBranchRules('o', 'r', 'main'), /boom/);
});

test('getBranchProtection resolves ok with the raw payload on success', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => ({ required_status_checks: null }),
    }),
  );
  assert.deepEqual(port.getBranchProtection('o', 'r', 'main'), {
    outcome: 'ok',
    value: { required_status_checks: null },
  });
});

test('getRepositoryFileContentAtRef resolves not-found on a 404 and ok with the raw content otherwise', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => 'YmFzZTY0',
    }),
  );
  assert.deepEqual(
    port.getRepositoryFileContentAtRef(
      'other-owner/other-repo',
      '.github/idd/config.json',
      'deadbeef',
    ),
    { outcome: 'ok', value: 'YmFzZTY0' },
  );

  const notFoundPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        const error = new Error('HTTP 404') as Error & { stderr?: string };
        error.stderr = 'gh: Not Found (HTTP 404)';
        throw error;
      },
    }),
  );
  assert.deepEqual(
    notFoundPort.getRepositoryFileContentAtRef('o/r', 'x', 'y'),
    { outcome: 'not-found' },
  );
});

test('getRepositoryFileContentAtRef encodes each path segment so reserved characters stay in the path', () => {
  const calls: (readonly string[])[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        calls.push([...args]);
        return 'Y29udGVudA==';
      },
    }),
  );
  assert.deepEqual(
    port.getRepositoryFileContentAtRef('o/r', 'src/a?b#c d.mts', 'deadbeef'),
    { outcome: 'ok', value: 'Y29udGVudA==' },
  );
  assert.equal(calls[0]?.[1], 'repos/o/r/contents/src/a%3Fb%23c%20d.mts');
});

test('getMergedChangeRequestMeta returns null when the PR is not merged, and the parsed meta when it is', () => {
  const notMergedPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { repository: { pullRequest: { merged: false } } },
        }),
    }),
  );
  assert.equal(notMergedPort.getMergedChangeRequestMeta(9), null);

  const mergedPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                number: 9,
                merged: true,
                mergedAt: '2026-01-01T00:00:00Z',
                headRefOid: 'head-sha',
                mergeCommit: { oid: 'deadbeef' },
              },
            },
          },
        }),
    }),
  );
  assert.deepEqual(mergedPort.getMergedChangeRequestMeta(9), {
    number: 9,
    merged: true,
    mergedAt: '2026-01-01T00:00:00Z',
    headRefOid: 'head-sha',
    mergeCommitOid: 'deadbeef',
  });
});

/** One merged-pull-request answer as the batched GraphQL query returns it. */
function mergedAnswer(number: number, merged = true) {
  return {
    number,
    merged,
    mergedAt: merged ? '2026-01-01T00:00:00Z' : null,
    headRefOid: `head-${number}`,
    mergeCommit: merged ? { oid: `merge-${number}` } : null,
  };
}

test('getMergedChangeRequestMetaBatch reads several pull requests in one aliased query and maps merged and unmerged answers (#5122)', () => {
  const calls: (readonly string[])[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        calls.push([...args]);
        return JSON.stringify({
          data: {
            repository: {
              pr7: mergedAnswer(7),
              pr9: mergedAnswer(9, false),
              pr12: mergedAnswer(12),
            },
          },
        });
      },
    }),
  );
  // 7 appears twice, so the query names it once.
  const answers = port.getMergedChangeRequestMetaBatch([12, 7, 9, 7]);

  assert.equal(calls.length, 1);
  const query = calls[0]?.find((arg) => arg.startsWith('query=')) ?? '';
  for (const number of [7, 9, 12]) {
    assert.equal(
      query.split(`pr${number}: pullRequest(number:${number})`).length,
      2,
      `pull request ${number} is selected exactly once`,
    );
  }
  assert.match(query, /number merged mergedAt headRefOid mergeCommit\{oid\}/);
  assert.ok(calls[0]?.includes('owner=o'));
  assert.ok(calls[0]?.includes('repo=r'));
  assert.deepEqual(
    [...answers.keys()].sort((a, b) => a - b),
    [7, 9, 12],
  );
  assert.deepEqual(answers.get(7), {
    number: 7,
    merged: true,
    mergedAt: '2026-01-01T00:00:00Z',
    headRefOid: 'head-7',
    mergeCommitOid: 'merge-7',
  });
  assert.equal(answers.get(9), null);
  assert.equal(answers.get(12)?.mergeCommitOid, 'merge-12');
});

test('getMergedChangeRequestMetaBatch makes no call for an empty list and bounds one call to 25 distinct pull requests (#5122)', () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        calls += 1;
        return JSON.stringify({
          data: {
            repository: Object.fromEntries(
              Array.from({ length: 25 }, (_, index) => [
                `pr${index + 1}`,
                mergedAnswer(index + 1),
              ]),
            ),
          },
        });
      },
    }),
  );
  assert.equal(port.getMergedChangeRequestMetaBatch([]).size, 0);
  assert.equal(calls, 0);

  const numbers = Array.from({ length: 25 }, (_, index) => index + 1);
  // Repeats do not count toward the bound, and 25 distinct numbers make one call.
  assert.equal(
    port.getMergedChangeRequestMetaBatch([...numbers, ...numbers]).size,
    25,
  );
  assert.equal(calls, 1);

  assert.throws(
    () => port.getMergedChangeRequestMetaBatch([...numbers, 26]),
    /26 pull requests exceed the limit of 25/,
  );
  assert.equal(calls, 1, 'an oversized list sends nothing');
});

test('getMergedChangeRequestMetaBatch rejects a number that is not a positive integer before any call (#5122)', () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        calls += 1;
        return '{}';
      },
    }),
  );
  for (const bad of [0, -3, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(
      () => port.getMergedChangeRequestMetaBatch([4, bad]),
      /not a positive integer pull request number/,
    );
  }
  assert.equal(calls, 0, 'the query text never carries an unchecked number');
});

test('getMergedChangeRequestMetaBatch is all-or-nothing: an error, a missing answer or a mismatched number throws (#5122)', () => {
  const withResponse = (response: unknown) =>
    createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghText: () => JSON.stringify(response) }),
    );
  const answered = { pr3: mergedAnswer(3), pr4: mergedAnswer(4) };

  assert.throws(
    () =>
      withResponse({
        data: { repository: answered },
        errors: [{ message: 'Could not resolve to a PullRequest' }],
      }).getMergedChangeRequestMetaBatch([3, 4]),
    /getMergedChangeRequestMetaBatch failed: Could not resolve/,
  );
  assert.throws(
    () =>
      withResponse({
        data: { repository: { pr3: mergedAnswer(3), pr4: null } },
      }).getMergedChangeRequestMetaBatch([3, 4]),
    /no answer for pull request #4/,
  );
  assert.throws(
    () =>
      withResponse({
        data: { repository: { pr3: mergedAnswer(3) } },
      }).getMergedChangeRequestMetaBatch([3, 4]),
    /no answer for pull request #4/,
  );
  assert.throws(
    () =>
      withResponse({
        data: { repository: { pr3: mergedAnswer(3), pr4: mergedAnswer(5) } },
      }).getMergedChangeRequestMetaBatch([3, 4]),
    /answer for pull request #4 names #5/,
  );
  assert.throws(
    () =>
      withResponse({
        data: { repository: null },
      }).getMergedChangeRequestMetaBatch([3, 4]),
    /no repository/,
  );
});

test('getMergedChangeRequestMetaBatch rejects a malformed answer rather than reading it as unmerged (#5122)', () => {
  const withResponse = (response: unknown) =>
    createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghText: () => JSON.stringify(response) }),
    );

  // A partial answer has no merged field: it throws, it does not map to null.
  assert.throws(
    () =>
      withResponse({
        data: { repository: { pr3: mergedAnswer(3), pr4: { number: 4 } } },
      }).getMergedChangeRequestMetaBatch([3, 4]),
    /pull request #4 has no boolean merged field/,
  );
  // A merged value that is not a boolean throws too.
  assert.throws(
    () =>
      withResponse({
        data: {
          repository: {
            pr3: mergedAnswer(3),
            pr4: { ...mergedAnswer(4), merged: 'true' },
          },
        },
      }).getMergedChangeRequestMetaBatch([3, 4]),
    /pull request #4 has no boolean merged field/,
  );
  // A merged answer whose metadata has the wrong type throws.
  assert.throws(
    () =>
      withResponse({
        data: {
          repository: {
            pr3: mergedAnswer(3),
            pr4: { ...mergedAnswer(4), mergedAt: 1_700_000_000 },
          },
        },
      }).getMergedChangeRequestMetaBatch([3, 4]),
    /pull request #4 has a malformed metadata field/,
  );
  // A number that is not a number, a metadata field of the wrong type, an
  // absent key, and a merge commit that is neither null nor an object all
  // throw, merged or not.
  const reject = (pr4: unknown, message: RegExp) =>
    assert.throws(
      () =>
        withResponse({
          data: { repository: { pr3: mergedAnswer(3), pr4 } },
        }).getMergedChangeRequestMetaBatch([3, 4]),
      message,
    );
  reject(
    { ...mergedAnswer(4), number: '4' },
    /pull request #4 has no numeric number field/,
  );
  reject(
    { ...mergedAnswer(4), headRefOid: 7 },
    /pull request #4 has a malformed metadata field/,
  );
  reject(
    { ...mergedAnswer(4), mergeCommit: { oid: 7 } },
    /pull request #4 has a malformed metadata field/,
  );
  reject(
    { ...mergedAnswer(4), mergeCommit: 'abc' },
    /pull request #4 has a malformed metadata field/,
  );
  reject(
    { ...mergedAnswer(4), mergeCommit: [] },
    /pull request #4 has a malformed metadata field/,
  );
  reject(
    { ...mergedAnswer(4), mergeCommit: {} },
    /pull request #4 has a malformed metadata field/,
  );
  reject(
    { number: 4, merged: true },
    /pull request #4 has a malformed metadata field/,
  );
  // Each metadata key absent on its own is malformed too.
  reject(
    { ...mergedAnswer(4), mergedAt: undefined },
    /pull request #4 has a malformed metadata field/,
  );
  reject(
    { ...mergedAnswer(4), headRefOid: undefined },
    /pull request #4 has a malformed metadata field/,
  );
  reject(
    { ...mergedAnswer(4), mergeCommit: undefined },
    /pull request #4 has a malformed metadata field/,
  );
  reject(
    {
      number: 4,
      merged: false,
      mergedAt: 1_700_000_000,
      headRefOid: 'head-4',
      mergeCommit: null,
    },
    /pull request #4 has a malformed metadata field/,
  );
  // Well-formed answers still map: an unmerged answer to null, and a merged
  // answer with no merge commit to a null merge commit oid.
  const unmerged = withResponse({
    data: { repository: { pr3: mergedAnswer(3), pr4: mergedAnswer(4, false) } },
  }).getMergedChangeRequestMetaBatch([3, 4]);
  assert.equal(unmerged.get(4), null);
  const merged = withResponse({
    data: {
      repository: {
        pr3: mergedAnswer(3),
        pr4: { ...mergedAnswer(4), mergeCommit: null },
      },
    },
  }).getMergedChangeRequestMetaBatch([3, 4]);
  assert.deepEqual(merged.get(4), {
    number: 4,
    merged: true,
    mergedAt: '2026-01-01T00:00:00Z',
    headRefOid: 'head-4',
    mergeCommitOid: null,
  });
  // A merge commit whose oid is null maps to a null merge commit oid.
  const nullOid = withResponse({
    data: {
      repository: {
        pr3: mergedAnswer(3),
        pr4: { ...mergedAnswer(4), mergeCommit: { oid: null } },
      },
    },
  }).getMergedChangeRequestMetaBatch([3, 4]);
  assert.equal(nullOid.get(4)?.mergeCommitOid, null);
});

test('getMergedChangeRequestMetaBatch lets a failed call and a load-control refusal propagate unchanged (#5122)', () => {
  const failure = new Error('gh failed');
  const refusal = createLoadControlRefusal({
    outcome: 'not-dispatched',
    reason: 'busy',
  });
  for (const thrown of [failure, refusal]) {
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: () => {
          throw thrown;
        },
      }),
    );
    assert.throws(
      () => port.getMergedChangeRequestMetaBatch([3, 4]),
      (error: unknown) => error === thrown,
    );
  }
});

test('postReviewCommentReply POSTs to the PR-scoped comment-reply endpoint (regression guard: the PR number segment was dropped in an earlier draft)', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return JSON.stringify({ id: 555 });
      },
    }),
  );
  const result = port.postReviewCommentReply(42, 99, '**Accepted** -- done.');
  assert.deepEqual(result, { id: 555 });
  assert.ok(
    capturedArgs?.includes('repos/o/r/pulls/42/comments/99/replies'),
    `expected the PR number (42) in the reply path, got: ${capturedArgs?.join(' ')}`,
  );
});

test('resolveChangeRequestReviewThread throws unless GitHub confirms isResolved', () => {
  const okPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { resolveReviewThread: { thread: { isResolved: true } } },
        }),
    }),
  );
  assert.doesNotThrow(() => okPort.resolveChangeRequestReviewThread('T_1'));

  const unconfirmedPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { resolveReviewThread: { thread: { isResolved: false } } },
        }),
    }),
  );
  assert.throws(
    () => unconfirmedPort.resolveChangeRequestReviewThread('T_1'),
    /did not confirm/,
  );
});

test('mergeChangeRequest and mergeChangeRequestAdmin build distinct arg shapes (--admin only on the admin variant)', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return 'merged';
      },
    }),
  );
  port.mergeChangeRequest(42, 'deadbeef');
  assert.deepEqual(capturedArgs, [
    'pr',
    'merge',
    '42',
    '-R',
    'o/r',
    '--merge',
    '--match-head-commit',
    'deadbeef',
  ]);
  port.mergeChangeRequestAdmin(42, 'deadbeef');
  assert.deepEqual(capturedArgs, [
    'pr',
    'merge',
    '42',
    '-R',
    'o/r',
    '--merge',
    '--match-head-commit',
    'deadbeef',
    '--admin',
  ]);
});

test('mergeChangeRequestAtRepo targets an explicit owner/repo distinct from the port locator', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'ambient-owner',
    'ambient-repo',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return 'merged';
      },
    }),
  );
  port.mergeChangeRequestAtRepo('other-owner', 'other-repo', 42, 'deadbeef');
  assert.deepEqual(capturedArgs, [
    'pr',
    'merge',
    '42',
    '-R',
    'other-owner/other-repo',
    '--merge',
    '--match-head-commit',
    'deadbeef',
  ]);
});

test('getChangeRequestOutcomeAtRepo reads state, mergedAt and headRefOid from an explicit owner/repo (#3681)', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'ambient-owner',
    'ambient-repo',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return JSON.stringify({
          state: 'MERGED',
          mergedAt: '2026-10-01T03:04:05Z',
          headRefOid: 'deadbeef',
        });
      },
    }),
  );
  assert.deepEqual(
    port.getChangeRequestOutcomeAtRepo('other-owner', 'other-repo', 42),
    {
      state: 'MERGED',
      mergedAt: '2026-10-01T03:04:05Z',
      headRefOid: 'deadbeef',
    },
  );
  assert.deepEqual(capturedArgs, [
    'pr',
    'view',
    '42',
    '-R',
    'other-owner/other-repo',
    '--json',
    'state,mergedAt,headRefOid',
  ]);
});

test('getChangeRequestOutcomeAtRepo maps a never-merged pull request to a null mergedAt and upper-cases the state (#3681)', () => {
  for (const mergedAt of [null, '', '0001-01-01T00:00:00Z']) {
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: () =>
          JSON.stringify({ state: 'open', mergedAt, headRefOid: 'abc' }),
      }),
    );
    assert.deepEqual(port.getChangeRequestOutcomeAtRepo('o', 'r', 7), {
      state: 'OPEN',
      mergedAt: null,
      headRefOid: 'abc',
    });
  }
  const sparse = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: () => '{}' }),
  );
  assert.deepEqual(sparse.getChangeRequestOutcomeAtRepo('o', 'r', 7), {
    state: '',
    mergedAt: null,
    headRefOid: '',
  });
});

test('getChangeRequestOutcomeAtRepo returns null on a 404 and rethrows any other failure (#3681)', () => {
  const notFound = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        const error = new Error('HTTP 404') as Error & { stderr?: string };
        error.stderr = 'gh: Not Found (HTTP 404)';
        throw error;
      },
    }),
  );
  assert.equal(notFound.getChangeRequestOutcomeAtRepo('o', 'r', 7), null);

  const boom = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        const error = new Error('boom') as Error & { stderr?: string };
        error.stderr = 'gh: Internal Server Error (HTTP 500)';
        throw error;
      },
    }),
  );
  assert.throws(() => boom.getChangeRequestOutcomeAtRepo('o', 'r', 7), /boom/);
});

test('listChangeRequestChecks omits --required, unlike listRequiredChecks', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return '[]';
      },
    }),
  );
  port.listChangeRequestChecks(7);
  assert.ok(capturedArgs);
  assert.ok(!capturedArgs?.includes('--required'));
});

test('listChangeRequestChecks recovers a genuine no-present-checks response as an empty set', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        const error = new Error('gh failed') as Error & {
          status?: number;
          stderr?: string;
        };
        error.status = 1;
        error.stderr = "no checks reported on the 'main' branch";
        throw error;
      },
    }),
  );
  assert.deepEqual(port.listChangeRequestChecks(7), []);
});

test('getChangeRequestRequestedReviewerLoginsGraphql never throws, returning null on any failure', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        throw new Error('boom');
      },
    }),
  );
  assert.equal(port.getChangeRequestRequestedReviewerLoginsGraphql(7), null);
});

// kurone-kito/idd-skill#4721: closing references are read through GraphQL, and
// no `gh pr view` or `gh pr list` JSON list names the field. These helpers
// answer a fake `gh` by command so each test sees every call it makes.
function closingRefNode(number: number) {
  return { number, repository: { name: 'r', owner: { login: 'o' } } };
}

function singleClosingPage(nodes: unknown[]) {
  return { nodes, pageInfo: { hasNextPage: false, endCursor: null } };
}

function pullRequestClosingPayload(
  headRefOid: string,
  closingIssuesReferences: unknown,
) {
  return {
    data: {
      repository: {
        pullRequest: { headRefOid, closingIssuesReferences },
      },
    },
  };
}

function ghClosingRefFake(options: {
  prView: unknown;
  pullRequest?: (args: string[]) => unknown;
  scan?: (args: string[]) => unknown;
}): { calls: string[][]; ghText: GithubProviderAdapterDeps['ghText'] } {
  const calls: string[][] = [];
  const ghText = ((args: string[]) => {
    calls.push(args);
    if (args[0] === 'pr' && args[1] === 'view') {
      return JSON.stringify(options.prView);
    }
    const query = args.find((arg) => arg.startsWith('query=')) ?? '';
    if (args[0] === 'api' && args[1] === 'graphql') {
      if (query.includes('pullRequests(') && options.scan) {
        return JSON.stringify(options.scan(args));
      }
      if (query.includes('pullRequest(number') && options.pullRequest) {
        return JSON.stringify(options.pullRequest(args));
      }
    }
    throw new Error(`unexpected gh call: ${args.join(' ')}`);
  }) as GithubProviderAdapterDeps['ghText'];
  return { calls, ghText };
}

const CLOSING_REF_PR_VIEW = {
  headRefOid: 'deadbeef',
  headRefName: 'issue/7-example',
  baseRefName: 'main',
  url: 'https://example.invalid/pull/7',
  author: { login: 'contributor' },
  reviewDecision: null,
  statusCheckRollup: [],
  mergeable: 'MERGEABLE',
  mergeStateStatus: 'CLEAN',
  body: 'Closes #7',
};

test('getChangeRequestReadinessSnapshot maps all ten fields from pr view plus one GraphQL closing-reference read', () => {
  const fake = ghClosingRefFake({
    prView: {
      ...CLOSING_REF_PR_VIEW,
      reviewDecision: 'APPROVED',
      statusCheckRollup: [{ name: 'ci', state: 'SUCCESS' }],
    },
    pullRequest: () =>
      pullRequestClosingPayload(
        'deadbeef',
        singleClosingPage([closingRefNode(7)]),
      ),
  });
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: fake.ghText }),
  );
  assert.deepEqual(port.getChangeRequestReadinessSnapshot(7), {
    headSha: 'deadbeef',
    baseRefName: 'main',
    url: 'https://example.invalid/pull/7',
    authorLogin: 'contributor',
    reviewDecision: 'APPROVED',
    statusCheckRollup: [{ name: 'ci', state: 'SUCCESS' }],
    mergeable: 'MERGEABLE',
    mergeStateStatus: 'CLEAN',
    closingIssuesReferences: [closingRefNode(7)],
    body: 'Closes #7',
  });
  const prView = fake.calls.find(
    (args) => args[0] === 'pr' && args[1] === 'view',
  );
  assert.ok(prView?.includes('-R'));
  assert.ok(
    prView?.includes(
      'headRefOid,baseRefName,url,author,reviewDecision,statusCheckRollup,mergeable,mergeStateStatus,body',
    ),
  );
});

test('getChangeRequestReadinessSnapshot reports an absent or null pull request body as an empty string (#3624)', () => {
  for (const body of [undefined, null]) {
    const prView: Record<string, unknown> = { ...CLOSING_REF_PR_VIEW };
    delete prView.body;
    if (body !== undefined) {
      prView.body = body;
    }
    const fake = ghClosingRefFake({
      prView,
      pullRequest: () =>
        pullRequestClosingPayload('deadbeef', singleClosingPage([])),
    });
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghText: fake.ghText }),
    );
    assert.equal(port.getChangeRequestReadinessSnapshot(7).body, '');
  }
});

test('closing-reference reads never name closingIssuesReferences in a gh pr --json list and never call gh pr list (#4721)', () => {
  const fake = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: () =>
      pullRequestClosingPayload(
        'deadbeef',
        singleClosingPage([closingRefNode(7)]),
      ),
    scan: () => ({
      data: {
        repository: {
          pullRequests: {
            nodes: [
              {
                number: 42,
                closingIssuesReferences: singleClosingPage([closingRefNode(7)]),
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    }),
  });
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: fake.ghText }),
  );
  port.getChangeRequestConvergenceView(42);
  port.getChangeRequestReadinessSnapshot(42);
  assert.deepEqual(port.listIssueNumbersClosedByOpenChangeRequests(500), [7]);
  const ghPrCalls = fake.calls.filter((args) => args[0] === 'pr');
  assert.equal(ghPrCalls.length, 2);
  for (const args of ghPrCalls) {
    assert.ok(
      !args.some((arg) => arg.includes('closingIssuesReferences')),
      args.join(' '),
    );
  }
  assert.equal(
    fake.calls.some((args) => args[0] === 'pr' && args[1] === 'list'),
    false,
  );
});

test('getChangeRequestConvergenceView reads closing references across GraphQL pages (#4721)', () => {
  const fake = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: (args) =>
      args.includes('after=cursor-1')
        ? pullRequestClosingPayload(
            'deadbeef',
            singleClosingPage([closingRefNode(9)]),
          )
        : pullRequestClosingPayload('deadbeef', {
            nodes: [closingRefNode(7)],
            pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
          }),
  });
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: fake.ghText }),
  );
  const view = port.getChangeRequestConvergenceView(42);
  assert.equal(view.headSha, 'deadbeef');
  assert.deepEqual(view.closingIssuesReferences, [
    closingRefNode(7),
    closingRefNode(9),
  ]);
  assert.equal(fake.calls.filter((args) => args.includes('graphql')).length, 2);
});

test('getChangeRequestConvergenceView passes a non-string head name through as empty, and a real branch name unchanged (#4735)', () => {
  const numeric = ghClosingRefFake({
    prView: { ...CLOSING_REF_PR_VIEW, headRefName: 123 },
    pullRequest: () =>
      pullRequestClosingPayload('deadbeef', singleClosingPage([])),
  });
  const numericPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: numeric.ghText }),
  );
  assert.equal(numericPort.getChangeRequestConvergenceView(42).headRefName, '');

  const named = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: () =>
      pullRequestClosingPayload('deadbeef', singleClosingPage([])),
  });
  const namedPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: named.ghText }),
  );
  assert.equal(
    namedPort.getChangeRequestConvergenceView(42).headRefName,
    'issue/7-example',
  );
});

test('closing-reference lookup fails closed on error, malformed, or partial responses (#4721)', () => {
  const cases: [string, unknown, RegExp][] = [
    [
      'GraphQL errors',
      { errors: [{ message: 'Could not resolve to a PullRequest' }] },
      /closingIssuesReferences lookup failed: Could not resolve/,
    ],
    [
      'missing pull request',
      { data: { repository: { pullRequest: null } } },
      /pull request #42 was not found/,
    ],
    [
      'null connection',
      pullRequestClosingPayload('deadbeef', null),
      /connection is null\/absent or malformed/,
    ],
    [
      'non-array nodes',
      pullRequestClosingPayload('deadbeef', {
        nodes: 'x',
        pageInfo: { hasNextPage: false, endCursor: null },
      }),
      /connection is null\/absent or malformed/,
    ],
    [
      'missing pageInfo',
      pullRequestClosingPayload('deadbeef', { nodes: [] }),
      /connection is null\/absent or malformed/,
    ],
    [
      'non-boolean hasNextPage',
      pullRequestClosingPayload('deadbeef', {
        nodes: [],
        pageInfo: { hasNextPage: 'yes', endCursor: null },
      }),
      /connection is null\/absent or malformed/,
    ],
    [
      'null node',
      pullRequestClosingPayload('deadbeef', singleClosingPage([null])),
      /no usable number or repository identity/,
    ],
    [
      'reference without repository identity',
      pullRequestClosingPayload('deadbeef', singleClosingPage([{ number: 7 }])),
      /no usable number or repository identity/,
    ],
    [
      'reference without owner login',
      pullRequestClosingPayload(
        'deadbeef',
        singleClosingPage([{ number: 7, repository: { name: 'r' } }]),
      ),
      /no usable number or repository identity/,
    ],
    [
      'hasNextPage without endCursor',
      pullRequestClosingPayload('deadbeef', {
        nodes: [closingRefNode(7)],
        pageInfo: { hasNextPage: true, endCursor: null },
      }),
      /hasNextPage without endCursor/,
    ],
    [
      'head SHA absent',
      pullRequestClosingPayload('', singleClosingPage([])),
      /returned no head SHA/,
    ],
    [
      'head drift against pr view',
      pullRequestClosingPayload('bbbb', singleClosingPage([])),
      /head is bbbb, expected deadbeef/,
    ],
  ];
  for (const [label, payload, pattern] of cases) {
    const fake = ghClosingRefFake({
      prView: CLOSING_REF_PR_VIEW,
      pullRequest: () => payload,
    });
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghText: fake.ghText }),
    );
    assert.throws(
      () => port.getChangeRequestConvergenceView(42),
      pattern,
      label,
    );
  }
});

test('closing-reference lookup fails on head drift during pagination and on a page cap overrun (#4721)', () => {
  const driftFake = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: (args) =>
      args.includes('after=cursor-1')
        ? pullRequestClosingPayload('feedface', singleClosingPage([]))
        : pullRequestClosingPayload('deadbeef', {
            nodes: [closingRefNode(7)],
            pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
          }),
  });
  const driftPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: driftFake.ghText }),
  );
  assert.throws(
    () => driftPort.getChangeRequestConvergenceView(42),
    /head changed during pagination/,
  );

  const capFake = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: () =>
      pullRequestClosingPayload('deadbeef', {
        nodes: [closingRefNode(7)],
        pageInfo: { hasNextPage: true, endCursor: 'cursor-x' },
      }),
  });
  const capPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: capFake.ghText }),
  );
  assert.throws(
    () => capPort.getChangeRequestConvergenceView(42),
    /exceeded 20 pages/,
  );
});

function closingRefNodeWithUrl(number: number) {
  return {
    number,
    url: `https://example.invalid/issues/${number}`,
    repository: { name: 'r', owner: { login: 'o' } },
  };
}

const WRAPPER_HEAD = 'a'.repeat(40);

test('readChangeRequestClosingIssueReferences returns url and repository identity through the injected runner (#4737)', () => {
  const fake = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: () =>
      pullRequestClosingPayload(
        WRAPPER_HEAD,
        singleClosingPage([closingRefNodeWithUrl(7)]),
      ),
  });
  assert.deepEqual(
    readChangeRequestClosingIssueReferences(
      fake.ghText,
      'o',
      'r',
      42,
      WRAPPER_HEAD,
    ),
    [closingRefNodeWithUrl(7)],
  );
  const graphql = fake.calls.filter((args) => args.includes('graphql'));
  assert.equal(graphql.length, 1);
  assert.ok(
    graphql[0]?.some((arg) =>
      arg.includes('nodes{number url repository{name owner{login}}}'),
    ),
  );
  assert.equal(
    fake.calls.some((args) => args[0] === 'pr'),
    false,
  );
});

test('readChangeRequestClosingIssueReferences validates the expected head before any read and lower-cases an upper-case head (#4737)', () => {
  const fake = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: () =>
      pullRequestClosingPayload(
        WRAPPER_HEAD,
        singleClosingPage([closingRefNodeWithUrl(7)]),
      ),
  });
  const rejected: (string | null)[] = [
    null,
    '',
    'deadbeef',
    'a'.repeat(39),
    'a'.repeat(41),
    'g'.repeat(40),
    ` ${'a'.repeat(40)}`,
  ];
  for (const head of rejected) {
    assert.throws(
      () =>
        readChangeRequestClosingIssueReferences(
          fake.ghText,
          'o',
          'r',
          42,
          head,
        ),
      /expected head SHA/,
      `head ${JSON.stringify(head)}`,
    );
  }
  assert.equal(fake.calls.length, 0);
  assert.deepEqual(
    readChangeRequestClosingIssueReferences(
      fake.ghText,
      'o',
      'r',
      42,
      'A'.repeat(40),
    ),
    [closingRefNodeWithUrl(7)],
  );
});

test('readChangeRequestClosingIssueReferences fails rather than returning a reference without a url, or a head mismatch (#4737)', () => {
  const noUrl = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: () =>
      pullRequestClosingPayload(
        WRAPPER_HEAD,
        singleClosingPage([closingRefNode(7)]),
      ),
  });
  assert.throws(
    () =>
      readChangeRequestClosingIssueReferences(
        noUrl.ghText,
        'o',
        'r',
        42,
        WRAPPER_HEAD,
      ),
    /reference #7 has no url/,
  );

  const mismatch = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    pullRequest: () =>
      pullRequestClosingPayload(
        'b'.repeat(40),
        singleClosingPage([closingRefNodeWithUrl(7)]),
      ),
  });
  assert.throws(
    () =>
      readChangeRequestClosingIssueReferences(
        mismatch.ghText,
        'o',
        'r',
        42,
        WRAPPER_HEAD,
      ),
    /head is b+, expected a+/,
  );
});

test('readChangeRequestClosingIssueReferences propagates GraphQL errors and malformed connections (#4737)', () => {
  const cases: [unknown, RegExp][] = [
    [
      { errors: [{ message: 'Could not resolve to a PullRequest' }] },
      /closingIssuesReferences lookup failed: Could not resolve/,
    ],
    [
      pullRequestClosingPayload(WRAPPER_HEAD, null),
      /connection is null\/absent or malformed/,
    ],
    [
      pullRequestClosingPayload(WRAPPER_HEAD, {
        nodes: [closingRefNodeWithUrl(7)],
        pageInfo: { hasNextPage: true, endCursor: null },
      }),
      /reported hasNextPage without endCursor/,
    ],
  ];
  for (const [payload, pattern] of cases) {
    const fake = ghClosingRefFake({
      prView: CLOSING_REF_PR_VIEW,
      pullRequest: () => payload,
    });
    assert.throws(
      () =>
        readChangeRequestClosingIssueReferences(
          fake.ghText,
          'o',
          'r',
          42,
          WRAPPER_HEAD,
        ),
      pattern,
    );
  }
});

test('listIssueNumbersClosedByOpenChangeRequests pages open pull requests and reads overflow references in full (#4721)', () => {
  const fake = ghClosingRefFake({
    prView: CLOSING_REF_PR_VIEW,
    scan: (args) => {
      if (args.includes('after=page-1')) {
        return {
          data: {
            repository: {
              pullRequests: {
                nodes: [
                  {
                    number: 1003,
                    closingIssuesReferences: singleClosingPage([
                      closingRefNode(12),
                    ]),
                  },
                ],
                pageInfo: { hasNextPage: true, endCursor: 'page-2' },
              },
            },
          },
        };
      }
      return {
        data: {
          repository: {
            pullRequests: {
              nodes: [
                {
                  number: 1001,
                  closingIssuesReferences: singleClosingPage([
                    closingRefNode(10),
                  ]),
                },
                {
                  number: 1002,
                  closingIssuesReferences: {
                    nodes: [closingRefNode(11)],
                    pageInfo: { hasNextPage: true, endCursor: 'inner-1' },
                  },
                },
              ],
              pageInfo: { hasNextPage: true, endCursor: 'page-1' },
            },
          },
        },
      };
    },
    pullRequest: (args) =>
      args.includes('after=inner-1')
        ? pullRequestClosingPayload(
            'feedface',
            singleClosingPage([closingRefNode(13)]),
          )
        : pullRequestClosingPayload('feedface', {
            nodes: [closingRefNode(11)],
            pageInfo: { hasNextPage: true, endCursor: 'inner-1' },
          }),
  });
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: fake.ghText }),
  );
  const numbers = port.listIssueNumbersClosedByOpenChangeRequests(3);
  assert.deepEqual(
    [...numbers].sort((a, b) => a - b),
    [10, 11, 12, 13],
  );
  assert.ok(
    fake.calls.some((args) => args.includes('number=1002')),
    'the overflowing pull request was read in full',
  );
  assert.ok(
    fake.calls.some((args) => args.includes('after=page-1')),
    'the scan followed the pull-request cursor',
  );
  assert.deepEqual(port.listIssueNumbersClosedByOpenChangeRequests(0), []);
});

test('listIssueNumbersClosedByOpenChangeRequests fails on a malformed page instead of returning an empty set (#4721)', () => {
  const malformed = [
    [
      'null pullRequests connection',
      { data: { repository: { pullRequests: null } } },
      /open pull request scan: connection is null\/absent or malformed/,
    ],
    [
      'pull request without a number',
      {
        data: {
          repository: {
            pullRequests: {
              nodes: [{ closingIssuesReferences: singleClosingPage([]) }],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
      /a pull request has no usable number/,
    ],
    [
      'hasNextPage with no nodes',
      {
        data: {
          repository: {
            pullRequests: {
              nodes: [],
              pageInfo: { hasNextPage: true, endCursor: 'page-1' },
            },
          },
        },
      },
      /hasNextPage with no nodes/,
    ],
    [
      'inner closing-reference page with hasNextPage and no cursor',
      {
        data: {
          repository: {
            pullRequests: {
              nodes: [
                {
                  number: 1001,
                  closingIssuesReferences: {
                    nodes: [closingRefNode(10)],
                    pageInfo: { hasNextPage: true, endCursor: null },
                  },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        },
      },
      /pull request #1001 reported hasNextPage without endCursor/,
    ],
  ] as const;
  for (const [label, payload, pattern] of malformed) {
    const fake = ghClosingRefFake({
      prView: CLOSING_REF_PR_VIEW,
      scan: () => payload,
    });
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghText: fake.ghText }),
    );
    assert.throws(
      () => port.listIssueNumbersClosedByOpenChangeRequests(10),
      pattern,
      label,
    );
  }
});

test('getChangeRequestBranchAndChecks paginates the rollup and preserves workflow identity', () => {
  const calls: string[][] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        calls.push(args);
        const secondPage = args.includes('after=cursor-1');
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: 'head-sha',
                baseRefName: 'main',
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'ci',
                        status: secondPage ? 'IN_PROGRESS' : 'COMPLETED',
                        conclusion: secondPage ? null : 'SUCCESS',
                        detailsUrl: `https://example.test/${secondPage ? 'b' : 'a'}`,
                        startedAt: '2026-09-19T00:00:00Z',
                        completedAt: secondPage ? null : '2026-09-19T00:01:00Z',
                        checkSuite: {
                          app: { slug: 'github-actions' },
                          workflowRun: {
                            file: {
                              path: `.github/workflows/ci-${secondPage ? 'b' : 'a'}.yml`,
                            },
                            workflow: { name: 'shared-workflow' },
                          },
                        },
                      },
                    ],
                    pageInfo: {
                      hasNextPage: !secondPage,
                      endCursor: secondPage ? null : 'cursor-1',
                    },
                  },
                },
              },
            },
          },
        });
      },
    }),
  );

  assert.deepEqual(port.getChangeRequestBranchAndChecks(7), {
    headSha: 'head-sha',
    baseRefName: 'main',
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: 'ci',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        detailsUrl: 'https://example.test/a',
        startedAt: '2026-09-19T00:00:00Z',
        completedAt: '2026-09-19T00:01:00Z',
        appSlug: 'github-actions',
        workflowRunPresent: true,
        workflowName: 'shared-workflow',
        workflowPath: '.github/workflows/ci-a.yml',
      },
      {
        __typename: 'CheckRun',
        name: 'ci',
        status: 'IN_PROGRESS',
        conclusion: null,
        detailsUrl: 'https://example.test/b',
        startedAt: '2026-09-19T00:00:00Z',
        completedAt: null,
        appSlug: 'github-actions',
        workflowRunPresent: true,
        workflowName: 'shared-workflow',
        workflowPath: '.github/workflows/ci-b.yml',
      },
    ],
  });
  assert.equal(calls.length, 2);
  assert.ok(calls[0]?.some((arg) => arg.includes('contexts(first:100')));
  assert.ok(calls[1]?.includes('after=cursor-1'));
});

test('getChangeRequestBranchAndChecks preserves external app identity without a workflow run', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: 'head-sha',
                baseRefName: 'main',
                statusCheckRollup: {
                  contexts: {
                    nodes: [
                      {
                        __typename: 'CheckRun',
                        name: 'external-ci',
                        status: 'COMPLETED',
                        conclusion: 'SUCCESS',
                        detailsUrl: 'https://example.test/external-ci',
                        checkSuite: {
                          app: { slug: 'external-ci-app' },
                          workflowRun: null,
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: false, endCursor: null },
                  },
                },
              },
            },
          },
        }),
    }),
  );

  assert.deepEqual(port.getChangeRequestBranchAndChecks(7), {
    headSha: 'head-sha',
    baseRefName: 'main',
    statusCheckRollup: [
      {
        __typename: 'CheckRun',
        name: 'external-ci',
        status: 'COMPLETED',
        conclusion: 'SUCCESS',
        detailsUrl: 'https://example.test/external-ci',
        startedAt: undefined,
        completedAt: undefined,
        appSlug: 'external-ci-app',
        workflowRunPresent: false,
        workflowName: '',
        workflowPath: null,
      },
    ],
  });
});

test('getChangeRequestBranchAndChecks rejects head drift during rollup pagination', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        const secondPage = args.includes('after=cursor-1');
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                headRefOid: secondPage ? 'changed-head' : 'head-sha',
                baseRefName: 'main',
                statusCheckRollup: {
                  contexts: {
                    nodes: [],
                    pageInfo: {
                      hasNextPage: !secondPage,
                      endCursor: secondPage ? null : 'cursor-1',
                    },
                  },
                },
              },
            },
          },
        });
      },
    }),
  );

  assert.throws(
    () => port.getChangeRequestBranchAndChecks(7),
    /changed during status-check pagination/,
  );
});

test('getChangeRequestReviewsWithHeadCommitDate paginates reviews and fetches headCommittedAt once', () => {
  const pages = [
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviews: {
              pageInfo: { hasNextPage: true, endCursor: 'cursor-1' },
              nodes: [
                {
                  id: 'PRR_1',
                  commit: { oid: 'deadbeef' },
                  submittedAt: '2026-01-01T00:00:00Z',
                  state: 'COMMENTED',
                  author: { login: 'copilot', __typename: 'Bot' },
                  comments: { totalCount: 2 },
                  body: 'first page review',
                },
              ],
            },
            commits: {
              nodes: [{ commit: { committedDate: '2026-01-01T00:00:00Z' } }],
            },
          },
        },
      },
    }),
    JSON.stringify({
      data: {
        repository: {
          pullRequest: {
            reviews: {
              pageInfo: { hasNextPage: false, endCursor: null },
              nodes: [
                {
                  id: 'PRR_2',
                  commit: { oid: 'deadbeef' },
                  submittedAt: '2026-01-02T00:00:00Z',
                  author: { login: 'copilot', __typename: 'Bot' },
                  comments: { totalCount: 0 },
                  body: null,
                },
              ],
            },
            // Deliberately omitted on the second page -- headCommittedAt
            // must be captured once, from the first page, not overwritten
            // (or blanked) by a later page that lacks it.
            commits: { nodes: [] },
          },
        },
      },
    }),
  ];
  let call = 0;
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        const page = pages[call];
        call += 1;
        return page;
      },
    }),
  );
  assert.deepEqual(port.getChangeRequestReviewsWithHeadCommitDate(7), {
    reviews: [
      {
        id: 'PRR_1',
        authorLogin: 'copilot',
        authorTypename: 'Bot',
        submittedAt: '2026-01-01T00:00:00Z',
        commitId: 'deadbeef',
        commentCount: 2,
        body: 'first page review',
        // #3262: no `comments.nodes` in this fixture (only `totalCount`),
        // so the connection reads as truncated (2 comments claimed, 0
        // nodes fetched) -- fails closed to `replyOnly: false`.
        replyOnly: false,
        // kurone-kito/idd-skill#4015: the review state is passed through.
        state: 'COMMENTED',
      },
      {
        id: 'PRR_2',
        authorLogin: 'copilot',
        authorTypename: 'Bot',
        submittedAt: '2026-01-02T00:00:00Z',
        commitId: 'deadbeef',
        commentCount: 0,
        body: null,
        replyOnly: false,
        // An absent state maps to null, never a guessed value.
        state: null,
      },
    ],
    headCommittedAt: '2026-01-01T00:00:00Z',
  });
  assert.equal(call, 2);
});

test('#3262: getChangeRequestReviewsWithHeadCommitDate derives replyOnly from the comments.nodes replyTo selection', () => {
  const page = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviews: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              {
                id: 'PRR_full',
                commit: { oid: 'deadbeef' },
                submittedAt: '2026-09-20T07:00:00Z',
                author: { login: 'coderabbitai', __typename: 'Bot' },
                comments: {
                  totalCount: 2,
                  nodes: [{ replyTo: null }, { replyTo: null }],
                },
                body: 'full review',
              },
              {
                id: 'PRR_reply_only',
                commit: { oid: 'deadbeef' },
                submittedAt: '2026-09-20T07:17:35Z',
                author: { login: 'coderabbitai', __typename: 'Bot' },
                comments: {
                  totalCount: 1,
                  nodes: [{ replyTo: { id: 'RT_1' } }],
                },
                body: '',
              },
              {
                // No comments at all: never reply-only.
                id: 'PRR_empty',
                commit: { oid: 'deadbeef' },
                submittedAt: '2026-09-20T07:18:00Z',
                author: { login: 'coderabbitai', __typename: 'Bot' },
                comments: { totalCount: 0, nodes: [] },
                body: '',
              },
              {
                // Truncated connection (more comments than fetched nodes):
                // fails closed to `replyOnly: false`.
                id: 'PRR_truncated',
                commit: { oid: 'deadbeef' },
                submittedAt: '2026-09-20T07:19:00Z',
                author: { login: 'coderabbitai', __typename: 'Bot' },
                comments: {
                  totalCount: 3,
                  nodes: [{ replyTo: { id: 'RT_2' } }],
                },
                body: '',
              },
            ],
          },
          commits: {
            nodes: [{ commit: { committedDate: '2026-09-20T06:00:00Z' } }],
          },
        },
      },
    },
  });
  let capturedArgs: readonly unknown[] = [];
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return page;
      },
    }),
  );
  const { reviews } = port.getChangeRequestReviewsWithHeadCommitDate(3160);
  assert.deepEqual(
    reviews.map((review) => ({ id: review.id, replyOnly: review.replyOnly })),
    [
      { id: 'PRR_full', replyOnly: false },
      { id: 'PRR_reply_only', replyOnly: true },
      { id: 'PRR_empty', replyOnly: false },
      { id: 'PRR_truncated', replyOnly: false },
    ],
  );
  const queryArg = capturedArgs.find(
    (arg): arg is string => typeof arg === 'string' && arg.startsWith('query='),
  );
  assert.match(queryArg ?? '', /comments\(first:\s*100\)/);
  assert.match(queryArg ?? '', /replyTo\s*\{\s*id\s*\}/);
});

test('getChangeRequestAuthor maps login/__typename, and null when absent', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: { author: { login: 'octocat', __typename: 'User' } },
            },
          },
        }),
    }),
  );
  assert.deepEqual(port.getChangeRequestAuthor(7), {
    login: 'octocat',
    typename: 'User',
  });

  const absentPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({ data: { repository: { pullRequest: {} } } }),
    }),
  );
  assert.equal(absentPort.getChangeRequestAuthor(7), null);
});

test('listChangeRequestReviewThreadsWithAuthorType selects author.__typename, distinct from listChangeRequestReviewThreadsWithComments', () => {
  const singlePage = JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          reviewThreads: {
            nodes: [
              {
                id: 't1',
                isResolved: false,
                resolvedBy: null,
                comments: {
                  nodes: [
                    {
                      id: 'PRRC_1',
                      body: 'hi',
                      createdAt: '2026-01-01T00:00:00Z',
                      updatedAt: '2026-01-01T00:00:00Z',
                      author: { login: 'copilot', __typename: 'Bot' },
                      pullRequestReview: { id: 'PRR_1' },
                      lastEditedAt: null,
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
      },
    },
  });
  let capturedQuery: string | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedQuery = args.find((arg) =>
          arg.startsWith('query=query($owner'),
        );
        return singlePage;
      },
    }),
  );
  assert.deepEqual(port.listChangeRequestReviewThreadsWithAuthorType(7), [
    {
      id: 't1',
      isResolved: false,
      resolvedByLogin: null,
      comments: [
        {
          id: 'PRRC_1',
          body: 'hi',
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
          authorLogin: 'copilot',
          authorTypename: 'Bot',
          pullRequestReviewId: 'PRR_1',
          lastEditedAt: null,
        },
      ],
    },
  ]);
  assert.match(capturedQuery ?? '', /author \{ login __typename \}/);
});

test('listMergedChangeRequests builds the merged pr-list args, with and without a sinceDate search filter', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return JSON.stringify([
          { number: 5, mergedAt: '2026-01-01T00:00:00Z' },
        ]);
      },
    }),
  );
  assert.deepEqual(port.listMergedChangeRequests(50, null), [
    { number: 5, mergedAt: '2026-01-01T00:00:00Z' },
  ]);
  assert.deepEqual(capturedArgs, [
    'pr',
    'list',
    '-R',
    'o/r',
    '--state',
    'merged',
    '--limit',
    '50',
    '--json',
    'number,mergedAt',
  ]);

  port.listMergedChangeRequests(50, '2026-01-01');
  assert.ok(capturedArgs?.includes('--search'));
  assert.ok(capturedArgs?.includes('merged:>=2026-01-01'));
});

test('getWorkflowRun preserves a string runId above Number.MAX_SAFE_INTEGER exactly (regression guard)', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return '{}';
      },
    }),
  );
  port.getWorkflowRun('o', 'r', '9007199254740993');
  assert.ok(
    capturedArgs?.includes('repos/o/r/actions/runs/9007199254740993'),
    `expected the exact run id in the path, got: ${capturedArgs?.join(' ')}`,
  );
});

test('getWorkflowRunJobs calls the jobs sub-path and preserves a string runId above Number.MAX_SAFE_INTEGER exactly (kurone-kito/idd-skill#2912)', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return '{}';
      },
    }),
  );
  const result = port.getWorkflowRunJobs('o', 'r', '9007199254740993');
  assert.ok(
    capturedArgs?.includes('repos/o/r/actions/runs/9007199254740993/jobs'),
    `expected the exact run id in the jobs path, got: ${capturedArgs?.join(' ')}`,
  );
  assert.deepEqual(result, {});
});

// kurone-kito/idd-skill#2926
test('listCheckRunWorkflowPaths sends the commit oid/checkName as GraphQL variables and flattens checkSuites.nodes[].checkRuns.nodes[] into {detailsUrl, workflowPath, event}, resolving both workflowPath and event from checkSuite.workflowRun (never detailsUrl)', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return JSON.stringify({
          data: {
            repository: {
              object: {
                checkSuites: {
                  nodes: [
                    {
                      // A suite whose workflow run resolves cleanly.
                      workflowRun: {
                        file: { path: '.github/workflows/real.yml' },
                        // kurone-kito/idd-skill#3256
                        event: 'pull_request_target',
                      },
                      checkRuns: {
                        nodes: [
                          {
                            detailsUrl:
                              'https://github.com/o/r/actions/runs/1/job/1',
                          },
                        ],
                      },
                    },
                    {
                      // A suite with no workflowRun association at all
                      // (e.g. a manually-created check-run with no
                      // Actions-run provenance) -- must resolve to `null`,
                      // never an empty-string/absent-permissive value.
                      workflowRun: null,
                      checkRuns: {
                        nodes: [
                          {
                            detailsUrl:
                              'https://github.com/o/r/actions/runs/2/job/1',
                          },
                        ],
                      },
                    },
                    {
                      // A suite matching no check-run by name -- never
                      // contributes an entry.
                      workflowRun: {
                        file: { path: '.github/workflows/unrelated.yml' },
                        event: 'pull_request_target',
                      },
                      checkRuns: { nodes: [] },
                    },
                  ],
                },
              },
            },
          },
        });
      },
    }),
  );
  const result = port.listCheckRunWorkflowPaths(
    'o',
    'r',
    'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    'idd-advisory-convergence',
  );
  assert.deepEqual(result, [
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/1/job/1',
      workflowPath: '.github/workflows/real.yml',
      event: 'pull_request_target',
    },
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/2/job/1',
      workflowPath: null,
      event: null,
    },
  ]);
  assert.ok(
    capturedArgs?.some(
      (arg) => arg === 'sha=deadbeefdeadbeefdeadbeefdeadbeefdeadbeef',
    ),
    `expected the commit oid as a GraphQL variable, got: ${capturedArgs?.join(' ')}`,
  );
  assert.ok(
    capturedArgs?.some((arg) => arg === 'name=idd-advisory-convergence'),
    `expected the check name as a GraphQL variable, got: ${capturedArgs?.join(' ')}`,
  );
  assert.ok(
    !capturedArgs?.some((arg) => arg.includes('detailsUrl:')),
    'workflowPath resolution must never reference detailsUrl in the query itself',
  );
  // kurone-kito/idd-skill#3256: the GraphQL query itself must request
  // `event` alongside `file{path}` on `workflowRun` -- a regression here
  // would silently fall back to `event: undefined` on every live suite.
  assert.ok(
    capturedArgs?.some(
      (arg) => arg.includes('workflowRun{') && arg.includes('event'),
    ),
    `expected the workflowRun selection to request event, got: ${capturedArgs?.join(' ')}`,
  );
});

// kurone-kito/idd-skill#2926
test('listCheckRunWorkflowPaths returns [] when the commit object is absent (e.g. a bad oid), and throws on a GraphQL-level error', () => {
  const emptyPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => JSON.stringify({ data: { repository: { object: null } } }),
    }),
  );
  assert.deepEqual(
    emptyPort.listCheckRunWorkflowPaths('o', 'r', 'x'.repeat(40), 'check'),
    [],
  );

  const erroringPort = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({ errors: [{ message: 'something went wrong' }] }),
    }),
  );
  assert.throws(
    () =>
      erroringPort.listCheckRunWorkflowPaths('o', 'r', 'x'.repeat(40), 'check'),
    /listCheckRunWorkflowPaths failed/,
  );
});

// kurone-kito/idd-skill#2926 (C1 critique finding): GraphQL can return a
// `null` list item for a nullable type under a partial-error response --
// both a `null` checkSuite node and a `null` checkRun node must be skipped
// cleanly, not thrown as a generic TypeError.
test('listCheckRunWorkflowPaths skips a null checkSuite list item instead of throwing', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              object: {
                checkSuites: {
                  nodes: [
                    null,
                    {
                      workflowRun: {
                        file: { path: '.github/workflows/real.yml' },
                      },
                      checkRuns: {
                        nodes: [
                          {
                            detailsUrl:
                              'https://github.com/o/r/actions/runs/1/job/1',
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
    }),
  );
  const result = port.listCheckRunWorkflowPaths(
    'o',
    'r',
    'x'.repeat(40),
    'idd-advisory-convergence',
  );
  assert.deepEqual(result, [
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/1/job/1',
      workflowPath: '.github/workflows/real.yml',
      // kurone-kito/idd-skill#3256: the mock `workflowRun` above carries no
      // `event`, so it resolves to `null` -- same absence convention as
      // `workflowPath`.
      event: null,
    },
  ]);
});

// kurone-kito/idd-skill#2926 (round 3 -- Copilot review, PR #2930):
// regression guard for a real bug in round 2's own fix -- filtering `null`
// checkRun nodes BEFORE counting them let `[validCheckRun, null]` look like
// a trusted singleton (1 live entry) even though a second, unidentifiable
// check-run might be hiding behind the `null`. The suspicion count must use
// the RAW node list (including nulls), not the filtered live list.
test('listCheckRunWorkflowPaths treats a null checkRun entry alongside a real one as two matches, not a trusted singleton (round 3 fix)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              object: {
                checkSuites: {
                  nodes: [
                    {
                      workflowRun: {
                        file: { path: '.github/workflows/real.yml' },
                      },
                      checkRuns: {
                        nodes: [
                          null,
                          {
                            detailsUrl:
                              'https://github.com/o/r/actions/runs/1/job/1',
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
    }),
  );
  const result = port.listCheckRunWorkflowPaths(
    'o',
    'r',
    'x'.repeat(40),
    'idd-advisory-convergence',
  );
  assert.deepEqual(result, [
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/1/job/1',
      workflowPath: null,
      // kurone-kito/idd-skill#3256: the same suite-ambiguity nulling as
      // `workflowPath` -- see `checkRunWorkflowPathsFromSuiteNodes`'s own
      // doc comment.
      event: null,
    },
  ]);
});

// kurone-kito/idd-skill#2926 (round 2 -- Copilot review, PR #2930): a check
// suite legitimately produces AT MOST ONE check-run instance of a given
// name; more than one is exactly what GitHub's own documented check-suite
// pooling quirk produces when a forged check-run (its own unique
// `detailsUrl`, so the duplicate-`detailsUrl` defense in
// pre-merge-readiness.mts never fires) gets attached to an existing
// GENUINE suite. Both instances must resolve to `null` (unresolved), never
// to the suite's real path -- the defense this issue's round 2 adds.
test('listCheckRunWorkflowPaths reports workflowPath null for EVERY check-run in a suite that has more than one matching check-run (same-suite ownership defense, round 2)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              object: {
                checkSuites: {
                  nodes: [
                    {
                      // Genuine check-run PLUS a forged one pooled into
                      // the SAME suite -- two matching check-runs sharing
                      // one suite.
                      workflowRun: {
                        file: {
                          path: '.github/workflows/idd-advisory-convergence.yml',
                        },
                      },
                      checkRuns: {
                        nodes: [
                          {
                            detailsUrl:
                              'https://github.com/o/r/actions/runs/1/job/1',
                          },
                          {
                            detailsUrl:
                              'https://github.com/o/r/actions/runs/2/job/1',
                          },
                        ],
                      },
                    },
                    {
                      // A separate, honest suite with exactly one match --
                      // must still resolve normally, proving the defense
                      // is scoped to the OFFENDING suite only.
                      workflowRun: {
                        file: { path: '.github/workflows/other.yml' },
                      },
                      checkRuns: {
                        nodes: [
                          {
                            detailsUrl:
                              'https://github.com/o/r/actions/runs/3/job/1',
                          },
                        ],
                      },
                    },
                  ],
                },
              },
            },
          },
        }),
    }),
  );
  const result = port.listCheckRunWorkflowPaths(
    'o',
    'r',
    'x'.repeat(40),
    'idd-advisory-convergence',
  );
  assert.deepEqual(result, [
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/1/job/1',
      workflowPath: null,
      // kurone-kito/idd-skill#3256: same same-suite-ambiguity nulling as
      // `workflowPath`.
      event: null,
    },
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/2/job/1',
      workflowPath: null,
      event: null,
    },
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/3/job/1',
      workflowPath: '.github/workflows/other.yml',
      event: null,
    },
  ]);
});

// kurone-kito/idd-skill#2926 (round 2 -- Copilot + Codex review, PR #2930):
// the original `checkSuites(first:100)` was not paginated, so a commit
// with more than 100 check suites silently lost coverage. This test forces
// a two-page walk (page 1 reports `hasNextPage: true`) and asserts both
// that the SECOND page's entry is included in the final result and that
// the cursor from page 1 is threaded into page 2's own GraphQL variables.
test('listCheckRunWorkflowPaths paginates the checkSuites connection to completion instead of silently truncating at the first page (round 2)', () => {
  let callCount = 0;
  const capturedArgsByCall: string[][] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgsByCall.push(args);
        callCount += 1;
        if (callCount === 1) {
          return JSON.stringify({
            data: {
              repository: {
                object: {
                  checkSuites: {
                    nodes: [
                      {
                        workflowRun: {
                          file: { path: '.github/workflows/a.yml' },
                          event: 'pull_request_target',
                        },
                        checkRuns: {
                          nodes: [
                            {
                              detailsUrl:
                                'https://github.com/o/r/actions/runs/1/job/1',
                            },
                          ],
                        },
                      },
                    ],
                    pageInfo: { hasNextPage: true, endCursor: 'CURSOR_1' },
                  },
                },
              },
            },
          });
        }
        return JSON.stringify({
          data: {
            repository: {
              object: {
                checkSuites: {
                  nodes: [
                    {
                      workflowRun: {
                        file: { path: '.github/workflows/b.yml' },
                        event: 'pull_request',
                      },
                      checkRuns: {
                        nodes: [
                          {
                            detailsUrl:
                              'https://github.com/o/r/actions/runs/2/job/1',
                          },
                        ],
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        });
      },
    }),
  );
  const result = port.listCheckRunWorkflowPaths(
    'o',
    'r',
    'x'.repeat(40),
    'idd-advisory-convergence',
  );
  assert.equal(callCount, 2);
  assert.deepEqual(result, [
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/1/job/1',
      workflowPath: '.github/workflows/a.yml',
      event: 'pull_request_target',
    },
    {
      detailsUrl: 'https://github.com/o/r/actions/runs/2/job/1',
      workflowPath: '.github/workflows/b.yml',
      event: 'pull_request',
    },
  ]);
  assert.ok(
    capturedArgsByCall[1]?.some((arg) => arg === 'after=CURSOR_1'),
    `expected page 1's endCursor threaded into page 2's variables, got: ${capturedArgsByCall[1]?.join(' ')}`,
  );
});

test('listCheckRunWorkflowPaths throws after exceeding the check-suite page budget rather than looping forever (round 2)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              object: {
                checkSuites: {
                  nodes: [],
                  pageInfo: { hasNextPage: true, endCursor: 'ALWAYS_NEXT' },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () =>
      port.listCheckRunWorkflowPaths(
        'o',
        'r',
        'x'.repeat(40),
        'idd-advisory-convergence',
      ),
    /exceeded \d+ check-suite pages/,
  );
});

test('listWorkflowRunArtifacts calls the artifacts sub-path and preserves a string runId above Number.MAX_SAFE_INTEGER exactly (kurone-kito/idd-skill#2912, round 2)', () => {
  let capturedArgs: string[] | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgs = args;
        return '{}';
      },
    }),
  );
  const result = port.listWorkflowRunArtifacts('o', 'r', '9007199254740993');
  assert.ok(
    capturedArgs?.includes('repos/o/r/actions/runs/9007199254740993/artifacts'),
    `expected the exact run id in the artifacts path, got: ${capturedArgs?.join(' ')}`,
  );
  assert.deepEqual(result, {});
});

test('listWorkflowRuns preserves a databaseId above Number.MAX_SAFE_INTEGER exactly (Codex review, PR #2429)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify([
          {
            databaseId: '9007199254740993',
            conclusion: 'success',
            status: 'completed',
            createdAt: '2026-01-01T00:00:00Z',
          },
        ]),
    }),
  );
  const runs = port.listWorkflowRuns('o', 'r', 'CI', 10);
  assert.equal(runs[0]?.id, '9007199254740993');
});

test('listCapabilityDeclarations reports every provider-contract group supported, no network call', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        throw new Error('listCapabilityDeclarations must not call gh');
      },
    }),
  );
  const declarations = port.listCapabilityDeclarations();
  assert.equal(declarations.length, 11);
  assert.ok(
    declarations.every((declaration) => declaration.supported === true),
  );
  const advisoryReview = declarations.find(
    (declaration) => declaration.group === 'advisory-review',
  );
  assert.equal(advisoryReview?.requirement, 'optional');
  const changeRequests = declarations.find(
    (declaration) => declaration.group === 'change-requests',
  );
  assert.equal(changeRequests?.requirement, 'required');
});

// ---------------------------------------------------------------------------
// GHES `--hostname` on raw `gh api graphql` calls (Codex review, PR #2429):
// gh-exec.mts's shared ghGraphql/ghApiJson helpers resolve the correct GHES
// host (#1962), but this file's paginated GraphQL methods build their own
// `gh api graphql` args by hand (a tight-loop stdin hazard, #1396) rather
// than routing through that shared helper -- several of #2267's methods
// replaced an old call path that DID resolve the host this way
// (advisory-convergence.mts's fetchPrAuthor/fetchReviewThreads,
// review-clause.mts's fetchReviewsAndHeadCommit, advisory-wait-state.mts's
// requested-reviewer query all imported gh-exec.mts's ghGraphql), so
// omitting `--hostname` here was a genuine regression for a GHES adopter.
// ---------------------------------------------------------------------------

function withGhHostEnv(
  overrides: { GH_HOST?: string; GITHUB_SERVER_URL?: string },
  run: () => void,
): void {
  const originalGhHost = process.env.GH_HOST;
  const originalServerUrl = process.env.GITHUB_SERVER_URL;
  if (overrides.GH_HOST === undefined) {
    delete process.env.GH_HOST;
  } else {
    process.env.GH_HOST = overrides.GH_HOST;
  }
  if (overrides.GITHUB_SERVER_URL === undefined) {
    delete process.env.GITHUB_SERVER_URL;
  } else {
    process.env.GITHUB_SERVER_URL = overrides.GITHUB_SERVER_URL;
  }
  try {
    run();
  } finally {
    if (originalGhHost === undefined) {
      delete process.env.GH_HOST;
    } else {
      process.env.GH_HOST = originalGhHost;
    }
    if (originalServerUrl === undefined) {
      delete process.env.GITHUB_SERVER_URL;
    } else {
      process.env.GITHUB_SERVER_URL = originalServerUrl;
    }
  }
}

test('getChangeRequestAuthor targets the resolved GHES host on a raw gh api graphql call', () => {
  withGhHostEnv({ GITHUB_SERVER_URL: 'https://ghes.example.com' }, () => {
    let capturedArgs: string[] | undefined;
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: (args) => {
          capturedArgs = args;
          return JSON.stringify({ data: { repository: { pullRequest: {} } } });
        },
      }),
    );
    port.getChangeRequestAuthor(7);
    const hostnameIndex = capturedArgs?.indexOf('--hostname') ?? -1;
    assert.ok(
      hostnameIndex >= 0,
      `expected --hostname in args, got: ${capturedArgs?.join(' ')}`,
    );
    assert.equal(capturedArgs?.[hostnameIndex + 1], 'ghes.example.com');
  });
});

test('getChangeRequestAuthor omits --hostname for github.com (no regression on the common case)', () => {
  withGhHostEnv({ GITHUB_SERVER_URL: 'https://github.com' }, () => {
    let capturedArgs: string[] | undefined;
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: (args) => {
          capturedArgs = args;
          return JSON.stringify({ data: { repository: { pullRequest: {} } } });
        },
      }),
    );
    port.getChangeRequestAuthor(7);
    assert.ok(!capturedArgs?.includes('--hostname'));
  });
});

test('getMergedChangeRequestMetaBatch targets the resolved GHES host, and omits --hostname for github.com (#5122)', () => {
  const hostnameArgFor = (serverUrl: string) => {
    let capturedArgs: string[] | undefined;
    withGhHostEnv({ GITHUB_SERVER_URL: serverUrl }, () => {
      const port = createGithubProviderAdapter(
        'o',
        'r',
        fakeDeps({
          ghText: (args) => {
            capturedArgs = args;
            return JSON.stringify({
              data: { repository: { pr3: mergedAnswer(3) } },
            });
          },
        }),
      );
      port.getMergedChangeRequestMetaBatch([3]);
    });
    const index = capturedArgs?.indexOf('--hostname') ?? -1;
    return index < 0 ? null : capturedArgs?.[index + 1];
  };
  assert.equal(hostnameArgFor('https://ghes.example.com'), 'ghes.example.com');
  assert.equal(hostnameArgFor('https://github.com'), null);
});

test('getChangeRequestReviewsWithHeadCommitDate throws on a GraphQL errors payload instead of treating it as no evidence (CodeRabbit review, PR #2429)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({ errors: [{ message: 'boom' }], data: null }),
    }),
  );
  assert.throws(
    () => port.getChangeRequestReviewsWithHeadCommitDate(7),
    /boom/,
  );
});

// getChangeRequestHeadObservedAt (kurone-kito/idd-skill#3253): the earliest
// GitHub-recorded check-suite createdAt for the PR's current HEAD commit --
// a GitHub-observed anchor, unlike getChangeRequestReviewsWithHeadCommitDate's
// headCommittedAt. Deliberately fail-closed (never throws) on every failure
// mode, unlike the structurally similar listCheckRunWorkflowPaths above.
function headObservedAtPage({
  headRefOid = 'deadbeef',
  commitOid = 'deadbeef',
  createdAts = [],
  hasNextPage = false,
  endCursor = null as string | null,
}: {
  headRefOid?: string;
  commitOid?: string | null;
  createdAts?: string[];
  hasNextPage?: boolean;
  endCursor?: string | null;
} = {}): string {
  return JSON.stringify({
    data: {
      repository: {
        pullRequest: {
          headRefOid,
          commits: {
            nodes:
              commitOid === null
                ? [{ commit: null }]
                : [
                    {
                      commit: {
                        oid: commitOid,
                        checkSuites: {
                          nodes: createdAts.map((createdAt) => ({
                            createdAt,
                          })),
                          pageInfo: { hasNextPage, endCursor },
                        },
                      },
                    },
                  ],
          },
        },
      },
    },
  });
}

test('getChangeRequestHeadObservedAt returns the earliest check-suite createdAt across pages', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        headObservedAtPage({
          createdAts: ['2026-09-22T01:35:21Z', '2026-09-22T01:36:00Z'],
        }),
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '2026-09-22T01:35:21Z');
});

test('getChangeRequestHeadObservedAt paginates checkSuites to completion, threading endCursor forward', () => {
  let call = 0;
  const capturedArgsByCall: string[][] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedArgsByCall.push(args);
        call += 1;
        return call === 1
          ? headObservedAtPage({
              createdAts: ['2026-09-22T02:00:00Z'],
              hasNextPage: true,
              endCursor: 'CURSOR_1',
            })
          : headObservedAtPage({
              createdAts: ['2026-09-22T01:00:00Z'],
              hasNextPage: false,
              endCursor: null,
            });
      },
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '2026-09-22T01:00:00Z');
  assert.equal(call, 2);
  assert.ok(
    capturedArgsByCall[1]?.some((arg) => arg === 'after=CURSOR_1'),
    `expected page 1's endCursor threaded into page 2's variables, got: ${capturedArgsByCall[1]?.join(' ')}`,
  );
});

test('getChangeRequestHeadObservedAt returns empty when the queried commit oid no longer matches headRefOid', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        headObservedAtPage({
          headRefOid: 'newsha',
          commitOid: 'oldsha',
          createdAts: ['2026-09-22T01:00:00Z'],
        }),
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '');
});

test('getChangeRequestHeadObservedAt aborts with empty on a HEAD move detected mid-walk (not only on the first page)', () => {
  let call = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        call += 1;
        return call === 1
          ? headObservedAtPage({
              headRefOid: 'sha1',
              commitOid: 'sha1',
              createdAts: ['2026-09-22T02:00:00Z'],
              hasNextPage: true,
              endCursor: 'CURSOR_1',
            })
          : headObservedAtPage({
              // A push landed between page 1 and page 2's fetch.
              headRefOid: 'sha2',
              commitOid: 'sha1',
              createdAts: ['2026-09-22T01:00:00Z'],
            });
      },
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '');
  assert.equal(call, 2);
});

test('getChangeRequestHeadObservedAt aborts with empty when the HEAD moves and both oids advance together (kurone-kito/idd-skill#3253, Copilot review, PR #3404)', () => {
  // Page 1 is internally consistent (sha1/sha1), and so is page 2
  // (sha2/sha2, since a push landed between fetches and each fetch
  // re-reads the PR's now-current headRefOid) -- the per-page equality
  // check alone cannot catch this; only pinning the first page's
  // headRefOid and rejecting a later page that disagrees with it does.
  let call = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        call += 1;
        return call === 1
          ? headObservedAtPage({
              headRefOid: 'sha1',
              commitOid: 'sha1',
              createdAts: ['2026-09-22T02:00:00Z'],
              hasNextPage: true,
              endCursor: 'CURSOR_1',
            })
          : headObservedAtPage({
              headRefOid: 'sha2',
              commitOid: 'sha2',
              createdAts: ['2026-09-22T01:00:00Z'],
            });
      },
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '');
  assert.equal(call, 2);
});

test('getChangeRequestHeadObservedAt returns empty when the commit has no check suites', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => headObservedAtPage({ createdAts: [] }),
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '');
});

test('getChangeRequestHeadObservedAt returns empty when a page reports hasNextPage without an endCursor', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        headObservedAtPage({
          createdAts: ['2026-09-22T01:00:00Z'],
          hasNextPage: true,
          endCursor: null,
        }),
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '');
});

test('getChangeRequestHeadObservedAt returns empty rather than throwing when the check-suite page walk exceeds its page budget', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        headObservedAtPage({
          createdAts: ['2026-09-22T01:00:00Z'],
          hasNextPage: true,
          endCursor: 'CURSOR_NEXT',
        }),
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '');
});

test('getChangeRequestHeadObservedAt returns empty rather than throwing on a GraphQL errors payload', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({ errors: [{ message: 'boom' }], data: null }),
    }),
  );
  assert.equal(port.getChangeRequestHeadObservedAt(7), '');
});

// listChangeRequestGraphqlComments / listChangeRequestGraphqlReviews
// (Codex review, PR #2429): a missing pullRequest node or connection must
// fail fast rather than silently read as zero comments/reviews, matching
// merged-pr-feedback-sweep.mts's pre-migration fetchAllNodes -- otherwise a
// transient/permission anomaly makes a PR look "clean" instead of failing
// loudly.
test('listChangeRequestGraphqlComments returns nodes on a normal payload', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                comments: {
                  nodes: [
                    {
                      body: 'hi',
                      url: 'https://example.invalid',
                      createdAt: '2026-01-01T00:00:00Z',
                      updatedAt: '2026-01-01T00:00:00Z',
                      author: { login: 'octocat' },
                      // #3246: proves the field is selected and mapped,
                      // not merely tolerated when absent.
                      lastEditedAt: '2026-01-01T00:05:00Z',
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.deepEqual(port.listChangeRequestGraphqlComments(7), [
    {
      body: 'hi',
      url: 'https://example.invalid',
      createdAt: '2026-01-01T00:00:00Z',
      updatedAt: '2026-01-01T00:00:00Z',
      authorLogin: 'octocat',
      lastEditedAt: '2026-01-01T00:05:00Z',
    },
  ]);
});

test('listChangeRequestGraphqlComments throws on a missing pullRequest node', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => JSON.stringify({ data: { repository: {} } }),
    }),
  );
  assert.throws(
    () => port.listChangeRequestGraphqlComments(7),
    /no pullRequest node/,
  );
});

test('listChangeRequestGraphqlComments throws on a null comments connection', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { repository: { pullRequest: { comments: null } } },
        }),
    }),
  );
  assert.throws(
    () => port.listChangeRequestGraphqlComments(7),
    /null comments connection/,
  );
});

// kurone-kito/idd-skill#3259: the query must select the reviewed commit's
// oid so `merged-pr-feedback-sweep.mts` can bind a `review-ack:` marker to
// the SPECIFIC review it acknowledges, not just the PR's current HEAD.
test('listChangeRequestGraphqlReviews selects the commit oid and maps it to commitOid', () => {
  let capturedQuery: string | undefined;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        capturedQuery = args.find((arg) => arg.startsWith('query=query('));
        return JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  nodes: [
                    {
                      body: 'hi',
                      url: 'https://example.invalid',
                      state: 'COMMENTED',
                      submittedAt: '2026-01-01T00:00:00Z',
                      author: { login: 'octocat' },
                      commit: {
                        oid: 'a5a56e57267540dc046659c600bcb7c62bdc3949',
                      },
                      comments: { totalCount: 0, nodes: [] },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        });
      },
    }),
  );
  assert.deepEqual(port.listChangeRequestGraphqlReviews(7), [
    {
      body: 'hi',
      url: 'https://example.invalid',
      state: 'COMMENTED',
      submittedAt: '2026-01-01T00:00:00Z',
      authorLogin: 'octocat',
      commitOid: 'a5a56e57267540dc046659c600bcb7c62bdc3949',
      commentCount: 0,
      replyOnly: false,
    },
  ]);
  assert.match(capturedQuery ?? '', /commit \{ oid \}/);
  assert.match(capturedQuery ?? '', /comments\(first:100\)/);
  assert.match(capturedQuery ?? '', /replyTo \{ id \}/);
});

test('listChangeRequestGraphqlReviews maps a missing commit oid to null', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  nodes: [
                    {
                      body: 'hi',
                      url: 'https://example.invalid',
                      state: 'COMMENTED',
                      submittedAt: '2026-01-01T00:00:00Z',
                      author: { login: 'octocat' },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.equal(port.listChangeRequestGraphqlReviews(7)[0].commitOid, null);
  assert.equal(port.listChangeRequestGraphqlReviews(7)[0].commentCount, null);
  assert.equal(port.listChangeRequestGraphqlReviews(7)[0].replyOnly, false);
});

test('listChangeRequestGraphqlReviews proves reply-only only for a complete non-empty comment connection', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  nodes: [
                    {
                      body: 'reply',
                      url: 'https://example.invalid',
                      state: 'COMMENTED',
                      submittedAt: '2026-01-01T00:00:00Z',
                      author: { login: 'octocat' },
                      commit: { oid: 'head-sha' },
                      comments: {
                        totalCount: 1,
                        nodes: [{ replyTo: { id: 'thread-1' } }],
                      },
                    },
                    {
                      body: 'truncated',
                      url: 'https://example.invalid/2',
                      state: 'COMMENTED',
                      submittedAt: '2026-01-01T00:01:00Z',
                      author: { login: 'octocat' },
                      commit: { oid: 'head-sha' },
                      comments: {
                        totalCount: 2,
                        nodes: [{ replyTo: { id: 'thread-2' } }],
                      },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  const reviews = port.listChangeRequestGraphqlReviews(7);
  assert.equal(reviews[0].commentCount, 1);
  assert.equal(reviews[0].replyOnly, true);
  assert.equal(reviews[1].commentCount, null);
  assert.equal(reviews[1].replyOnly, false);
});

test('#3564: listChangeRequestGraphqlReviews fails closed when comment nodes are missing', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  nodes: [
                    {
                      body: 'incomplete',
                      comments: { totalCount: 0 },
                    },
                  ],
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  const review = port.listChangeRequestGraphqlReviews(7)[0];
  assert.equal(review.commentCount, null);
  assert.equal(review.replyOnly, false);
});

test('listChangeRequestGraphqlReviews throws when review nodes are missing', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviews: {
                  pageInfo: { hasNextPage: false, endCursor: null },
                },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.listChangeRequestGraphqlReviews(7),
    /reviews connection is malformed \(missing nodes\)/,
  );
});

test('listChangeRequestGraphqlReviews throws on a missing pullRequest node', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => JSON.stringify({ data: { repository: {} } }),
    }),
  );
  assert.throws(
    () => port.listChangeRequestGraphqlReviews(7),
    /no pullRequest node/,
  );
});

test('listChangeRequestGraphqlReviews throws on a null reviews connection', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { repository: { pullRequest: { reviews: null } } },
        }),
    }),
  );
  assert.throws(
    () => port.listChangeRequestGraphqlReviews(7),
    /null reviews connection/,
  );
});

test('listChangeRequestGraphqlReviews throws when review pageInfo is missing', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: {
            repository: {
              pullRequest: {
                reviews: { nodes: [] },
              },
            },
          },
        }),
    }),
  );
  assert.throws(
    () => port.listChangeRequestGraphqlReviews(7),
    /malformed \(missing pageInfo\/hasNextPage\)/,
  );
});

// --- postWorkItemComment retry / verification (#2460) -----------------------

test('postWorkItemComment retries once after a transient failure and returns the second attempt', () => {
  let ghTextCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        if (ghTextCalls === 1) {
          // A retryable 5xx -- HTTP 401 is now classified non-retryable
          // (#3275) and covered by its own dedicated test below.
          throw new Error('transient: (HTTP 502)');
        }
        return JSON.stringify({
          id: 42,
          html_url: 'https://example/42',
          body: 'marker body',
        });
      },
      // No matching comment exists yet -- the prior attempt genuinely
      // failed, so the retry-then-dedupe-check path must fall through to
      // a fresh POST rather than returning a false match.
      ghApiJson: () => [],
    }),
  );
  const result = port.postWorkItemComment(9, 'marker body');
  assert.deepEqual(result, { id: 42, htmlUrl: 'https://example/42' });
  assert.equal(ghTextCalls, 2);
});

test('postWorkItemComment retries and succeeds on a no-derivable-status failure after a successful no-match duplicate check (Copilot review, #3275)', () => {
  // Distinct from the (HTTP 502) case above (a derivable status) and from
  // the "duplicate-check itself fails" case elsewhere: here the POST
  // failure carries no derivable HTTP status at all (e.g. a transport
  // timeout), and the duplicate-body re-read completes successfully with
  // no match, so the retry must proceed and the second POST must succeed
  // -- proving null status is treated as retryable, not fail-fast.
  let ghTextCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        if (ghTextCalls === 1) {
          throw new Error('ETIMEDOUT');
        }
        return JSON.stringify({
          id: 42,
          html_url: 'https://example/42',
          body: 'marker body',
        });
      },
      ghApiJson: () => [],
    }),
  );
  const result = port.postWorkItemComment(9, 'marker body');
  assert.deepEqual(result, { id: 42, htmlUrl: 'https://example/42' });
  assert.equal(ghTextCalls, 2);
});

test('postWorkItemComment parses the id/html_url from a real `gh api --include` HTTP-header envelope, not just a bare JSON body (Copilot review, #3275)', () => {
  // Every other success-path test mocks `ghText` returning a bare JSON
  // body, which only exercises `extractIncludedResponseBody`'s tolerant
  // fallback. This is the one test that mocks the actual `--include`
  // envelope shape `gh` produces (status line + header block + blank
  // line + JSON body), proving the header-stripping branch itself works.
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        [
          'HTTP/2.0 201 Created',
          'content-type: application/json; charset=utf-8',
          'x-ratelimit-remaining: 4999',
          '',
          JSON.stringify({
            id: 42,
            html_url: 'https://example/42',
            body: 'marker body',
          }),
        ].join('\r\n'),
    }),
  );
  const result = port.postWorkItemComment(9, 'marker body');
  assert.deepEqual(result, { id: 42, htmlUrl: 'https://example/42' });
});

test('postWorkItemComment returns the existing comment instead of double-posting when a retry finds an exact-body match', () => {
  let ghTextCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        throw new Error('ambiguous: ETIMEDOUT');
      },
      // The first attempt's failure was ambiguous: the write actually
      // landed server-side. The re-read must find it and short-circuit
      // instead of posting a duplicate.
      ghApiJson: () => [
        { id: 7, body: 'other comment', html_url: 'https://example/7' },
        { id: 8, body: 'marker body', html_url: 'https://example/8' },
      ],
    }),
  );
  const result = port.postWorkItemComment(9, 'marker body');
  assert.deepEqual(result, { id: 8, htmlUrl: 'https://example/8' });
  // Only the original attempt ran -- the dedupe match short-circuited
  // before a second POST.
  assert.equal(ghTextCalls, 1);
});

test('postWorkItemComment: a malformed row (e.g. null) in the dedupe scan never aborts the retry (Copilot review, #2504)', () => {
  let ghTextCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        if (ghTextCalls === 1) {
          // A retryable 5xx -- HTTP 401 is now classified non-retryable
          // (#3275).
          throw new Error('transient: (HTTP 502)');
        }
        return JSON.stringify({
          id: 42,
          html_url: 'https://example/42',
          body: 'marker body',
        });
      },
      // A stray `null` entry must not throw out of the best-effort dedupe
      // scan and abort the whole retry -- it should be skipped like any
      // other non-matching row, falling through to a genuine retry.
      ghApiJson: () => [null, { id: 7, body: 'other comment' }],
    }),
  );
  const result = port.postWorkItemComment(9, 'marker body');
  assert.deepEqual(result, { id: 42, htmlUrl: 'https://example/42' });
  assert.equal(ghTextCalls, 2);
});

// --- postWorkItemComment failure classification / Retry-After (#3275) ------

for (const status of [401, 404, 422]) {
  test(`postWorkItemComment fails immediately with no retry on a non-retryable HTTP ${status}`, () => {
    let ghTextCalls = 0;
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: () => {
          ghTextCalls += 1;
          throw new Error(`gh: HTTP ${status}`);
        },
        // The duplicate-check dependency is deliberately left without a
        // stub -- a non-retryable status must never reach it.
      }),
    );
    assert.throws(
      () => port.postWorkItemComment(9, 'marker body'),
      new RegExp(`HTTP ${status}`),
    );
    assert.equal(ghTextCalls, 1);
  });
}

for (const status of [401, 404, 422]) {
  test(`postWorkItemComment never reports a later-attempt HTTP ${status} as the failure (#4171)`, () => {
    let ghTextCalls = 0;
    let reads = 0;
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: () => {
          ghTextCalls += 1;
          // The first POST may have landed; the second is rejected.
          throw new Error(
            ghTextCalls === 1 ? 'gh: HTTP 502' : `gh: HTTP ${status}`,
          );
        },
        ghApiJson: () => {
          reads += 1;
          return [];
        },
      }),
    );
    assert.throws(
      () => port.postWorkItemComment(9, 'marker body'),
      (error: Error) => {
        assert.match(error.message, /HTTP 502/);
        assert.doesNotMatch(error.message, new RegExp(`HTTP ${status}`));
        return true;
      },
    );
    assert.equal(ghTextCalls, 2, 'no third POST after the rejection');
    assert.equal(reads, 2, 'the retry check and the final check both ran');
  });
}

test('postWorkItemComment returns a comment the final check finds after a later-attempt 422 (#4171)', () => {
  let ghTextCalls = 0;
  let reads = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        throw new Error(ghTextCalls === 1 ? 'gh: HTTP 502' : 'gh: HTTP 422');
      },
      ghApiJson: () => {
        reads += 1;
        // The first attempt shows up only on the final read.
        return reads === 1
          ? []
          : [{ id: 77, body: 'marker body', html_url: 'https://example/77' }];
      },
    }),
  );
  assert.deepEqual(port.postWorkItemComment(9, 'marker body'), {
    id: 77,
    htmlUrl: 'https://example/77',
  });
  assert.equal(ghTextCalls, 2);
});

test('postWorkItemComment throws "not verified" instead of retrying when a possibly-landed failure\'s duplicate-check re-read itself fails', () => {
  let ghTextCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        throw new Error('read ECONNRESET');
      },
      // ghApiJson intentionally left without a stub -- fakeDeps' default
      // throws, simulating a failed duplicate-body re-read after the
      // ambiguous POST failure above.
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    /may have landed.*not verified/i,
  );
  assert.equal(ghTextCalls, 1);
});

test('postWorkItemComment honors a Retry-After header before retrying', () => {
  let ghTextCalls = 0;
  const sleepDelays: number[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        if (ghTextCalls === 1) {
          const error = new Error('gh: HTTP 403') as Error & {
            stderr?: string;
          };
          error.stderr = 'gh: HTTP 403\nretry-after: 2';
          throw error;
        }
        return JSON.stringify({
          id: 42,
          html_url: 'https://example/42',
          body: 'marker body',
        });
      },
      ghApiJson: () => [],
      sleepSync: (ms: number) => {
        sleepDelays.push(ms);
      },
    }),
  );
  const result = port.postWorkItemComment(9, 'marker body');
  assert.deepEqual(result, { id: 42, htmlUrl: 'https://example/42' });
  assert.equal(ghTextCalls, 2);
  assert.equal(sleepDelays.length, 1);
  assert.ok(
    sleepDelays[0] >= 2000,
    `expected sleepSync to wait at least 2000ms, got ${sleepDelays[0]}`,
  );
});

test('postWorkItemComment fails closed instead of sleeping past the Retry-After cap', () => {
  let ghTextCalls = 0;
  const sleepDelays: number[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        const error = new Error('gh: HTTP 403') as Error & {
          stderr?: string;
        };
        error.stderr = 'gh: HTTP 403\nretry-after: 30';
        throw error;
      },
      ghApiJson: () => [],
      sleepSync: (ms: number) => {
        sleepDelays.push(ms);
      },
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    /may have landed.*not verified|exceeding the.*cap/i,
  );
  assert.equal(ghTextCalls, 1);
  assert.equal(sleepDelays.length, 0);
});

test('postWorkItemComment derives a rate-limit-reset wait from x-ratelimit-reset when x-ratelimit-remaining is 0', () => {
  let ghTextCalls = 0;
  const sleepDelays: number[] = [];
  const nowMs = 1_000_000_000_000;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        if (ghTextCalls === 1) {
          const error = new Error('gh: HTTP 403') as Error & {
            stderr?: string;
          };
          error.stderr = [
            'gh: HTTP 403',
            'x-ratelimit-remaining: 0',
            `x-ratelimit-reset: ${Math.floor(nowMs / 1000) + 3}`,
          ].join('\n');
          throw error;
        }
        return JSON.stringify({
          id: 42,
          html_url: 'https://example/42',
          body: 'marker body',
        });
      },
      ghApiJson: () => [],
      sleepSync: (ms: number) => {
        sleepDelays.push(ms);
      },
      now: () => nowMs,
    }),
  );
  const result = port.postWorkItemComment(9, 'marker body');
  assert.deepEqual(result, { id: 42, htmlUrl: 'https://example/42' });
  assert.equal(sleepDelays.length, 1);
  assert.ok(
    sleepDelays[0] >= 2900 && sleepDelays[0] <= 3000,
    `expected sleepSync to wait ~3000ms, got ${sleepDelays[0]}`,
  );
});

test('postWorkItemComment throws on a malformed successful response instead of returning a bad result', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => JSON.stringify({ html_url: 'https://example/1' }), // missing id
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    /malformed POST response/,
  );
});

test('postWorkItemComment does not retry a malformed successful response (Copilot review, #2504)', () => {
  // Unlike a transport failure, a malformed-but-200 response is a shape
  // bug -- retrying it is unlikely to help and would risk a double-post
  // if the best-effort dedupe read itself fails. It must fail fast
  // instead of consuming the remaining bounded attempts.
  let ghTextCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        return JSON.stringify({ html_url: 'https://example/1' }); // missing id, every call
      },
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    /malformed POST response/,
  );
  assert.equal(ghTextCalls, 1);
});

test('postWorkItemComment throws and does not retry when the stored body differs from the body sent (#3435)', () => {
  // A successful POST whose stored body was mutated (for example by an
  // environment that appends an attribution footer) must fail loudly.
  // Retrying cannot undo the mutation, and the exact-body duplicate
  // scan would not recognize the mutated comment.
  let ghTextCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        return JSON.stringify({
          id: 42,
          html_url: 'https://example/42',
          body: 'marker body\n\n---\n_Generated by Claude Code_',
        });
      },
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    /repos\/o\/r\/issues\/9[\s\S]*comment id 42[\s\S]*https:\/\/example\/42/,
  );
  assert.equal(ghTextCalls, 1);
});

test('postWorkItemComment throws the last error once retries are exhausted with no matching comment ever found', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        throw new Error('persistent: HTTP 500');
      },
      ghApiJson: () => [],
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    /persistent: HTTP 500/,
  );
});

test('postWorkItemComment returns the comment instead of throwing when the FINAL exhausted attempt actually landed (code review, #3275)', () => {
  // Every attempt fails ambiguously (a 5xx), but the duplicate-body
  // re-read only ever finds a match starting on the third (final)
  // check -- simulating the last POST attempt's write having landed
  // server-side despite the client seeing a failure. Without a
  // post-exhaustion duplicate check, this would incorrectly throw
  // "all attempts failed" instead of returning the comment that was
  // actually posted.
  let ghApiJsonCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        throw new Error('persistent: HTTP 500');
      },
      ghApiJson: () => {
        ghApiJsonCalls += 1;
        if (ghApiJsonCalls < 3) {
          return [];
        }
        return [{ id: 9, body: 'marker body', html_url: 'https://example/9' }];
      },
    }),
  );
  const result = port.postWorkItemComment(9, 'marker body');
  assert.deepEqual(result, { id: 9, htmlUrl: 'https://example/9' });
  assert.equal(ghApiJsonCalls, 3);
});

test('postWorkItemComment throws "not verified" when the FINAL exhausted attempt\'s own duplicate re-read fails (code review, #3275)', () => {
  let ghApiJsonCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        throw new Error('persistent: HTTP 500');
      },
      ghApiJson: () => {
        ghApiJsonCalls += 1;
        if (ghApiJsonCalls < 3) {
          return [];
        }
        throw new Error('read failed on the final check');
      },
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    /may have landed.*not verified/i,
  );
  assert.equal(ghApiJsonCalls, 3);
});

test('postWorkItemComment: a non-iterable duplicate-check result (e.g. a malformed API response) is classified check-failed, not thrown uncaught (code review, #3275)', () => {
  let ghTextCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        ghTextCalls += 1;
        throw new Error('ambiguous: ETIMEDOUT');
      },
      // A non-array, non-iterable value from ghApiJson (e.g. a malformed
      // GraphQL-shaped object) must not escape as an uncaught TypeError
      // from the `for...of` loop -- it should be classified the same as
      // any other duplicate-check failure.
      ghApiJson: () => ({ unexpected: 'shape' }) as unknown as never[],
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    /may have landed.*not verified/i,
  );
  assert.equal(ghTextCalls, 1);
});

test('postWorkItemComment always throws a real Error, even when the underlying failure is a non-Error value (Copilot review, #2504)', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      // Deliberately simulating a non-Error throw (e.g. from a misbehaving
      // dependency) to verify the retry loop's own Error-wrapping fallback.
      ghText: () => {
        throw 'persistent: not an Error instance';
      },
      ghApiJson: () => [],
    }),
  );
  assert.throws(
    () => port.postWorkItemComment(9, 'marker body'),
    (error: unknown) =>
      error instanceof Error &&
      /all 3 attempts failed/.test(error.message) &&
      /persistent: not an Error instance/.test(error.message),
  );
});

// ---------------------------------------------------------------------------
// listChangeRequestChangedFiles / listChangeRequestRenamedFromPaths
// (kurone-kito/idd-skill#2657, Codex review, PR #2895, round 12): round 11
// had the former include a renamed file's OLD path alongside its new one,
// so the self-referential-bootstrap-auto trigger-file allowlist check would
// still recognize a rename-shaped checker repair away from an allowlisted
// path. Round 12 found that polluted every OTHER consumer of the same
// general-purpose list too -- pre-merge-readiness.mts feeds it directly
// into CODEOWNERS resolution and required-reviewer pattern matching, where
// a stale rename source could introduce an obsolete reviewer or let an
// approval from the old path's owner substitute for the destination's real
// owner. Split into two methods: the general-purpose one now reports
// current paths only, and a new, narrowly-scoped one reports just the
// renamed-from paths for the one consumer that specifically needs them.
// ---------------------------------------------------------------------------

test('listChangeRequestChangedFiles reports only current paths, never a renamed-away previous_filename', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => [
        {
          filename: 'src/scripts/renamed-checker.mts',
          previous_filename: 'src/scripts/advisory-convergence.mts',
          status: 'renamed',
        },
        { filename: 'README.md', status: 'modified' },
      ],
    }),
  );

  assert.deepEqual(port.listChangeRequestChangedFiles(42), [
    'src/scripts/renamed-checker.mts',
    'README.md',
  ]);
});

test('listChangeRequestChangedFiles rethrows a paginated response-limit error (#3597)', () => {
  const limit = new GhPaginatedResponseLimitError(8, 9);
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        throw limit;
      },
    }),
  );
  assert.throws(
    () => port.listChangeRequestChangedFiles(42),
    (error: unknown) => error === limit,
  );
});

test("listChangeRequestRenamedFromPaths reports a renamed file's previous path", () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => [
        {
          filename: 'src/scripts/renamed-checker.mts',
          previous_filename: 'src/scripts/advisory-convergence.mts',
          status: 'renamed',
        },
        { filename: 'README.md', status: 'modified' },
      ],
    }),
  );

  assert.deepEqual(port.listChangeRequestRenamedFromPaths(42), [
    'src/scripts/advisory-convergence.mts',
  ]);
});

test('listChangeRequestRenamedFromPaths omits a path when previous_filename equals filename', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => [
        {
          filename: 'README.md',
          previous_filename: 'README.md',
          status: 'modified',
        },
      ],
    }),
  );

  assert.deepEqual(port.listChangeRequestRenamedFromPaths(42), []);
});

test('listChangeRequestRenamedFromPaths returns empty for a PR with no renames', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => [{ filename: 'README.md', status: 'modified' }],
    }),
  );

  assert.deepEqual(port.listChangeRequestRenamedFromPaths(42), []);
});

// #3336: `gh pr list --limit 100` silently capped listOpenChangeRequests at
// 100 rows, so findIssueRelatedOpenPrs (resume-route-selection.mts) could
// miss an issue's own open PR in a repository with more than 100 open pull
// requests. Verifies the paginated REST replacement returns every row and
// maps `url` from the REST `html_url` field (the web URL `gh pr list --json
// url` returned before this change), not the REST API `url` field.
test('listOpenChangeRequests returns all 101 rows via the paginated REST endpoint, mapping url from html_url (#3336)', () => {
  const calls: { path: string; options?: unknown }[] = [];
  const rows = Array.from({ length: 101 }, (_, index) => ({
    number: index + 1,
    title: `pr ${index + 1}`,
    body: `references #${index + 1}`,
    html_url: `https://github.com/o/r/pull/${index + 1}`,
    url: `https://api.github.com/repos/o/r/pulls/${index + 1}`,
  }));
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: (path: string, options?: unknown) => {
        calls.push({ path, options });
        return rows;
      },
    }),
  );

  const result = port.listOpenChangeRequests();

  assert.equal(result.length, 101);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].path, 'repos/o/r/pulls?state=open&per_page=100');
  assert.deepEqual(calls[0].options, { paginate: true });
  assert.equal(result[0].url, 'https://github.com/o/r/pull/1');
  assert.equal(result[100].url, 'https://github.com/o/r/pull/101');
  assert.ok(result.every((pr, index) => pr.url === rows[index].html_url));
});

// Issue 4372: a malformed raw row must fail the list, not be coerced into a row
// whose empty body reads as "no closing reference".
test('listOpenChangeRequests throws on a malformed raw row and keeps a null body valid', () => {
  const valid = {
    number: 5,
    title: 't',
    body: 'b',
    html_url: 'https://github.com/o/r/pull/5',
  };
  const listFor = (rows: unknown) =>
    createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({ ghApiJson: () => rows }),
    ).listOpenChangeRequests();

  assert.deepEqual(listFor([{ ...valid, body: null }]), [
    { number: 5, title: 't', body: '', url: valid.html_url },
  ]);
  const malformed: unknown[] = [
    { number: 5 },
    { ...valid, number: '7' },
    { ...valid, number: true },
    { ...valid, number: 0 },
    { ...valid, number: 1.5 },
    { ...valid, title: undefined },
    { ...valid, body: undefined },
    { ...valid, body: 7 },
    { ...valid, html_url: undefined },
    null,
    'row',
  ];
  for (const row of malformed) {
    assert.throws(() => listFor([valid, row]), /malformed row/);
  }
  assert.throws(() => listFor({}), /not an array/);
});

// ---------------------------------------------------------------------------
// #3598: the discovery loaders rebuild a failed `gh` call as a plain `Error`.
// The interruption classifier reads a timeout or a rate limit from the
// failure's own streams and codes, so each rebuild must keep that evidence
// (as non-enumerable own properties, never as `cause`) or a real timeout or
// throttle in exactly these loaders would look like an unclassifiable error.
// ---------------------------------------------------------------------------

const EVIDENCE_NOW_MS = Date.parse('2026-10-01T00:00:00.000Z');

function timedOutGhError(): Error {
  const error = new Error('Command failed: gh api SECRET-COMMAND-LINE');
  Object.defineProperty(error, 'code', {
    value: 'ETIMEDOUT',
    enumerable: false,
  });
  Object.defineProperty(error, 'killed', { value: true, enumerable: false });
  return error;
}

function assertEvidenceKept(error: unknown, expectedCode: string | null) {
  const carried = error as { code?: unknown; killed?: unknown };
  if (expectedCode !== null) {
    assert.equal(carried.code, expectedCode);
    assert.equal(carried.killed, true);
  }
  // Non-enumerable: an uncaught error never prints the captured streams.
  for (const key of [
    'code',
    'killed',
    'signal',
    'status',
    'stderr',
    'stdout',
  ]) {
    assert.equal(Object.keys(error as object).includes(key), false, key);
  }
  assert.equal((error as { cause?: unknown }).cause, undefined);
}

test('listWorkItemCommentsWithRetryAsync keeps timeout evidence on a rebuilt transport failure (#3598)', async () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        throw timedOutGhError();
      },
    }),
  );
  const error = await port
    .listWorkItemCommentsWithRetryAsync(900, { includeEditState: true })
    .then(
      () => null,
      (rejected: unknown) => rejected,
    );
  assert.ok(error instanceof Error);
  assertEvidenceKept(error, 'ETIMEDOUT');
  assert.equal(
    classifyDiscoverInterruption(error, EVIDENCE_NOW_MS)?.reason,
    'timeout',
  );
});

test('getWorkItemForTraversalAsync keeps timeout evidence on a rebuilt failure (#3598)', async () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        throw timedOutGhError();
      },
    }),
  );
  const error = await port.getWorkItemForTraversalAsync(900).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  assert.ok(error instanceof Error);
  assertEvidenceKept(error, 'ETIMEDOUT');
  assert.equal(
    classifyDiscoverInterruption(error, EVIDENCE_NOW_MS)?.reason,
    'timeout',
  );
});

test('listWorkItemSubIssueNodesAsync keeps rate-limit and timeout evidence on a rebuilt failure (#3598)', async () => {
  const rateLimited = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        throw Object.assign(new Error('Command failed: gh api graphql'), {
          stderr: 'gh: API rate limit exceeded for user ID 1. (HTTP 403)',
          stdout: '',
        });
      },
    }),
  );
  const throttled = await rateLimited.listWorkItemSubIssueNodesAsync(700).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  assert.ok(throttled instanceof Error);
  assertEvidenceKept(throttled, null);
  assert.equal(
    classifyDiscoverInterruption(throttled, EVIDENCE_NOW_MS)?.reason,
    'rate-limit',
  );

  const timedOut = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        throw timedOutGhError();
      },
    }),
  );
  const slow = await timedOut.listWorkItemSubIssueNodesAsync(700).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  assert.ok(slow instanceof Error);
  assertEvidenceKept(slow, 'ETIMEDOUT');
  assert.equal(
    classifyDiscoverInterruption(slow, EVIDENCE_NOW_MS)?.reason,
    'timeout',
  );
});

test('listWorkItemCommentsWithRetryAsync keeps a GraphQL rate-limit error that arrives with a successful exit (#3598)', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        calls += 1;
        return JSON.stringify({
          errors: [
            {
              type: 'RATE_LIMITED',
              message: 'API rate limit exceeded for user ID 1.',
            },
          ],
        });
      },
    }),
  );
  const error = await port
    .listWorkItemCommentsWithRetryAsync(900, { includeEditState: true })
    .then(
      () => null,
      (rejected: unknown) => rejected,
    );
  assert.ok(error instanceof Error);
  assert.equal(calls, 1, 'a non-retryable GraphQL error is not retried');
  assertEvidenceKept(error, null);
  assert.equal(
    classifyDiscoverInterruption(error, EVIDENCE_NOW_MS)?.reason,
    'rate-limit',
  );
});

test('listWorkItemSubIssueNodesAsync keeps a GraphQL rate-limit error that arrives with a successful exit (#3598)', async () => {
  let calls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        calls += 1;
        return JSON.stringify({
          errors: [
            {
              type: 'RATE_LIMITED',
              message: 'API rate limit exceeded for user ID 1.',
            },
          ],
        });
      },
    }),
  );
  const error = await port.listWorkItemSubIssueNodesAsync(700).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  assert.ok(error instanceof Error);
  assert.equal(calls, 3, 'the bounded retry still runs before giving up');
  assertEvidenceKept(error, null);
  assert.equal(
    classifyDiscoverInterruption(error, EVIDENCE_NOW_MS)?.reason,
    'rate-limit',
  );
});

test('a RATE_LIMITED GraphQL error type is kept even when its message has no rate-limit wording (#3598)', async () => {
  const body = JSON.stringify({
    errors: [{ type: 'RATE_LIMITED', message: 'Something went wrong.' }],
  });
  const comments = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghText: () => body }),
  );
  const commentError = await comments
    .listWorkItemCommentsWithRetryAsync(900, { includeEditState: true })
    .then(
      () => null,
      (rejected: unknown) => rejected,
    );
  assert.ok(commentError instanceof Error);
  assertEvidenceKept(commentError, null);
  assert.equal(
    classifyDiscoverInterruption(commentError, EVIDENCE_NOW_MS)?.reason,
    'rate-limit',
  );
  const subIssues = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({ ghTextAsync: async () => body }),
  );
  const subIssueError = await subIssues
    .listWorkItemSubIssueNodesAsync(700)
    .then(
      () => null,
      (rejected: unknown) => rejected,
    );
  assert.ok(subIssueError instanceof Error);
  assertEvidenceKept(subIssueError, null);
  assert.equal(
    classifyDiscoverInterruption(subIssueError, EVIDENCE_NOW_MS)?.reason,
    'rate-limit',
  );
});

test('GraphQL error evidence never carries response data or bodies (#3598)', async () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          data: { repository: { issue: { body: 'ISSUE-BODY-SECRET' } } },
          errors: [
            { type: 'RATE_LIMITED', message: 'API rate limit exceeded' },
          ],
        }),
    }),
  );
  const error = await port
    .listWorkItemCommentsWithRetryAsync(900, { includeEditState: true })
    .then(
      () => null,
      (rejected: unknown) => rejected,
    );
  assert.ok(error instanceof Error);
  const carried = error as { stdout?: string; stderr?: string };
  assert.equal(String(carried.stdout).includes('ISSUE-BODY-SECRET'), false);
  assert.equal(String(carried.stderr).includes('ISSUE-BODY-SECRET'), false);
});

test('a traversal failure that is neither a timeout nor a throttle stays unclassified (#3598)', async () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghTextAsync: async () => {
        throw Object.assign(new Error('gh failed'), {
          stderr: 'gh: Bad credentials (HTTP 401)',
        });
      },
    }),
  );
  const error = await port.getWorkItemForTraversalAsync(900).then(
    () => null,
    (rejected: unknown) => rejected,
  );
  assert.ok(error instanceof Error);
  assert.equal(classifyDiscoverInterruption(error, EVIDENCE_NOW_MS), null);
});

// #3945: a comment-read failure that the adapter rebuilds keeps the gh tag, so
// the helper classifier reads it as a transport failure, not an internal error.
function commentReadFailure(error: Error): unknown {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghApiJson: () => {
        throw new Error('REST must not be consulted');
      },
      ghText: () => {
        throw error;
      },
    }),
  );
  try {
    port.listWorkItemComments(900, { includeEditState: true });
  } catch (caught) {
    return caught;
  }
  throw new Error('the comment read must fail');
}

test('listWorkItemComments: a tagged 503 comment-read failure classifies as transport with its status (#3945)', () => {
  const error = tagGhCommandError(
    Object.assign(new Error('gh: HTTP 503'), { stderr: 'gh: HTTP 503' }),
  );
  const classified = classifyHelperError(commentReadFailure(error));
  assert.equal(classified.kind, 'transport');
  assert.equal(classified.httpStatus, 503);
});

test('listWorkItemComments: an untagged comment-read failure keeps its current classification (#3945)', () => {
  const error = Object.assign(new Error('gh: HTTP 503'), {
    stderr: 'gh: HTTP 503',
  });
  const classified = classifyHelperError(commentReadFailure(error));
  assert.equal(classified.kind, 'internal');
});

test('listWorkItemComments: a load-control refusal stays not dispatched after the rebuild (#3945)', () => {
  const refusal = tagGhCommandError(
    createLoadControlRefusal({ outcome: 'not-dispatched', reason: 'busy' }),
  );
  const classified = classifyHelperError(commentReadFailure(refusal));
  assert.equal(classified.kind, 'transport');
  assert.equal(classified.notDispatched, true);
});

test('listWorkItemComments: a composite error that wraps a refused read stays a plain transport failure (#3945)', () => {
  const composite = tagGhCommandError(
    Object.assign(new Error('composite write failed'), {
      stderr: 'gh: HTTP 503',
      cause: createLoadControlRefusal({
        outcome: 'not-dispatched',
        reason: 'busy',
      }),
    }),
  );
  const classified = classifyHelperError(commentReadFailure(composite));
  assert.equal(classified.kind, 'transport');
  assert.notEqual(classified.notDispatched, true);
});

// #5149: the base-file contents read gets an explicit buffer above Node's 1 MiB
// default, because the JSON envelope around base64 content can exceed it.
test('getRepositoryContentAtRef reads contents with a buffer of at least 4 MiB, the loop stdio options, and returns the parsed entry', () => {
  let seenArgs: readonly string[] = [];
  let seenOptions: { maxBuffer?: number; stdio?: unknown } | undefined;
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: (args, options) => {
        seenArgs = args;
        seenOptions = options as
          | { maxBuffer?: number; stdio?: unknown }
          | undefined;
        return JSON.stringify({
          type: 'file',
          encoding: 'base64',
          content: 'YQ==',
        });
      },
    }),
  );
  const entry = port.getRepositoryContentAtRef(
    'kurone-kito',
    'idd-skill',
    'tests/a.test.mts',
    'a'.repeat(40),
  );
  assert.deepEqual(entry, {
    type: 'file',
    encoding: 'base64',
    content: 'YQ==',
  });
  assert.ok(
    (seenOptions?.maxBuffer ?? 0) >= 4 * 1024 * 1024,
    `contents read buffer is ${seenOptions?.maxBuffer ?? 'unset'}`,
  );
  // Without these, gh's stderr passes to this process and every expected
  // 404 prints a "gh: Not Found" line (reproduced on PR #5203).
  assert.deepEqual(seenOptions?.stdio, ['ignore', 'pipe', 'pipe']);
  assert.ok(
    seenArgs.some((arg) =>
      arg.startsWith(
        'repos/kurone-kito/idd-skill/contents/tests/a.test.mts?ref=',
      ),
    ),
    `unexpected contents path in ${JSON.stringify(seenArgs)}`,
  );
});

test('getRepositoryContentAtRef returns null on a genuine 404 through the buffered read', () => {
  const port = createGithubProviderAdapter(
    'kurone-kito',
    'idd-skill',
    fakeDeps({
      ghText: () => {
        const error = new Error('HTTP 404') as Error & { stderr?: string };
        error.stderr = 'gh: Not Found (HTTP 404)';
        throw error;
      },
    }),
  );
  assert.equal(
    port.getRepositoryContentAtRef(
      'kurone-kito',
      'idd-skill',
      'missing.md',
      'a'.repeat(40),
    ),
    null,
  );
});

// ---------------------------------------------------------------------------
// getRepositoryFileBytesAtRef (#5341): the entry comes from the parent
// directory listing, the size limit applies to it, the raw read follows, and
// the git blob hash must match the listing sha.

function blobSha(bytes: Buffer): string {
  return createHash('sha1')
    .update(Buffer.from(`blob ${bytes.length}\0`, 'utf8'))
    .update(bytes)
    .digest('hex');
}

function listingEntry(
  name: string,
  bytes: Buffer,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    name,
    type: 'file',
    size: bytes.length,
    sha: blobSha(bytes),
    ...overrides,
  };
}

function listingText(entries: Record<string, unknown>[]): string {
  return JSON.stringify(entries);
}

function missingDirectoryError(): Error {
  const error = new Error('HTTP 404') as Error & { stderr?: string };
  error.stderr = 'gh: Not Found (HTTP 404)';
  return error;
}

test('getRepositoryFileBytesAtRef returns the exact bytes when the listing sha matches the blob hash (#5341)', () => {
  const bytes = Buffer.concat([
    Buffer.from('  exact\n\nbytes '),
    Buffer.from([0xff, 0xfe, 0x00]),
    Buffer.from(' \n'),
  ]);
  let rawArgs: readonly string[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => listingText([listingEntry('a.txt', bytes)]),
      ghBytesUnbounded: (args) => {
        rawArgs = [...args];
        return bytes;
      },
    }),
  );
  assert.deepEqual(
    port.getRepositoryFileBytesAtRef('o', 'r', 'dir/a.txt', 'main'),
    { outcome: 'ok', bytes },
  );
  assert.ok(rawArgs.includes('Accept: application/vnd.github.raw'));
});

test('getRepositoryFileBytesAtRef maps a zero-byte CODEOWNERS file to ok with empty bytes (#5342)', () => {
  const bytes = Buffer.alloc(0);
  let rawRequests = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => listingText([listingEntry('CODEOWNERS', bytes)]),
      ghBytesUnbounded: () => {
        rawRequests += 1;
        return bytes;
      },
    }),
  );
  assert.deepEqual(
    port.getRepositoryFileBytesAtRef('o', 'r', '.github/CODEOWNERS', 'main'),
    { outcome: 'ok', bytes },
  );
  assert.equal(rawRequests, 1);
});

test('getRepositoryFileBytesAtRef returns a 5 MiB and a 50 MiB file in full, past the old 1 MB contents limit (#5342)', () => {
  for (const size of [5 * 1024 * 1024, 50 * 1024 * 1024]) {
    const bytes = Buffer.alloc(size, 0x61);
    bytes[size - 1] = 0x0a;
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: () => listingText([listingEntry('big.bin', bytes)]),
        ghBytesUnbounded: () => bytes,
      }),
    );
    const outcome = port.getRepositoryFileBytesAtRef(
      'o',
      'r',
      'data/big.bin',
      'main',
    );
    assert.equal(outcome.outcome, 'ok');
    if (outcome.outcome === 'ok') {
      assert.equal(outcome.bytes.length, size);
      assert.ok(outcome.bytes.equals(bytes));
    }
  }
});

test('getRepositoryFileBytesAtRef reports a child of a base file as not-found, with no raw request (#5342)', () => {
  // A file that the base has at the parent's path has no children, so a
  // converted file-to-directory change reads its new nested path as absent.
  let rawRequests = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        JSON.stringify({
          type: 'file',
          name: 'docs',
          size: 3,
          sha: 'a'.repeat(40),
        }),
      ghBytesUnbounded: () => {
        rawRequests += 1;
        return Buffer.from('x');
      },
    }),
  );
  assert.deepEqual(
    port.getRepositoryFileBytesAtRef('o', 'r', 'docs/new.md', 'main'),
    { outcome: 'not-found' },
  );
  assert.equal(rawRequests, 0);
});

test('getRepositoryFileBytesAtRef lists the parent and reads the path, encoding each segment (#5341)', () => {
  const bytes = Buffer.from('x');
  const calls: string[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        calls.push(args[1] ?? '');
        return listingText([listingEntry('d e.txt', bytes)]);
      },
      ghBytesUnbounded: (args) => {
        calls.push(args[1] ?? '');
        return bytes;
      },
    }),
  );
  port.getRepositoryFileBytesAtRef('o', 'r', 'a?b#c/d e.txt', 'main');
  assert.deepEqual(calls, [
    'repos/o/r/contents/a%3Fb%23c?ref=main',
    'repos/o/r/contents/a%3Fb%23c/d%20e.txt?ref=main',
  ]);
});

test('getRepositoryFileBytesAtRef lists the root directory for a top-level file (#5341)', () => {
  const bytes = Buffer.from('root');
  const calls: string[] = [];
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: (args) => {
        calls.push(args[1] ?? '');
        return listingText([listingEntry('top.txt', bytes)]);
      },
      ghBytesUnbounded: () => bytes,
    }),
  );
  assert.deepEqual(
    port.getRepositoryFileBytesAtRef('o', 'r', 'top.txt', 'main'),
    { outcome: 'ok', bytes },
  );
  assert.equal(calls[0], 'repos/o/r/contents?ref=main');
});

test('getRepositoryFileBytesAtRef returns not-found when the parent is missing or lacks the name, with no raw request (#5341)', () => {
  let rawCalls = 0;
  const missingParent = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => {
        throw missingDirectoryError();
      },
      ghBytesUnbounded: () => {
        rawCalls += 1;
        return Buffer.alloc(0);
      },
    }),
  );
  assert.deepEqual(
    missingParent.getRepositoryFileBytesAtRef(
      'o',
      'r',
      'gone/missing.txt',
      'main',
    ),
    { outcome: 'not-found' },
  );

  const absentName = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => listingText([listingEntry('other.txt', Buffer.from('y'))]),
      ghBytesUnbounded: () => {
        rawCalls += 1;
        return Buffer.alloc(0);
      },
    }),
  );
  assert.deepEqual(
    absentName.getRepositoryFileBytesAtRef('o', 'r', 'missing.txt', 'main'),
    { outcome: 'not-found' },
  );
  assert.equal(rawCalls, 0);
});

test('getRepositoryFileBytesAtRef returns not-a-file for a directory, symlink, or submodule entry, with no raw request (#5341)', () => {
  for (const type of ['dir', 'symlink', 'submodule']) {
    let rawCalls = 0;
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: () =>
          listingText([{ name: 'p', type, size: 0, sha: 'a'.repeat(40) }]),
        ghBytesUnbounded: () => {
          rawCalls += 1;
          return Buffer.alloc(0);
        },
      }),
    );
    assert.deepEqual(
      port.getRepositoryFileBytesAtRef('o', 'r', 'p', 'main'),
      { outcome: 'not-a-file' },
      type,
    );
    assert.equal(rawCalls, 0, type);
  }
});

test('getRepositoryFileBytesAtRef applies the 104,857,600-byte limit exactly (#5341)', () => {
  const bytes = Buffer.from('limit');
  let rawCalls = 0;
  const atLimit = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        listingText([listingEntry('big.bin', bytes, { size: 104_857_600 })]),
      ghBytesUnbounded: () => {
        rawCalls += 1;
        return bytes;
      },
    }),
  );
  assert.deepEqual(
    atLimit.getRepositoryFileBytesAtRef('o', 'r', 'big.bin', 'main'),
    { outcome: 'ok', bytes },
  );
  assert.equal(rawCalls, 1);

  rawCalls = 0;
  const overLimit = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        listingText([listingEntry('big.bin', bytes, { size: 104_857_601 })]),
      ghBytesUnbounded: () => {
        rawCalls += 1;
        return bytes;
      },
    }),
  );
  assert.deepEqual(
    overLimit.getRepositoryFileBytesAtRef('o', 'r', 'big.bin', 'main'),
    { outcome: 'too-large' },
  );
  assert.equal(rawCalls, 0);
});

test('getRepositoryFileBytesAtRef throws on a file entry without a numeric size or a string sha, with no raw request (#5341)', () => {
  const badEntries = [
    { name: 'f', type: 'file', sha: 'a'.repeat(40) },
    { name: 'f', type: 'file', size: '5', sha: 'a'.repeat(40) },
    { name: 'f', type: 'file', size: 5 },
  ];
  for (const entry of badEntries) {
    let rawCalls = 0;
    const port = createGithubProviderAdapter(
      'o',
      'r',
      fakeDeps({
        ghText: () => listingText([entry]),
        ghBytesUnbounded: () => {
          rawCalls += 1;
          return Buffer.alloc(0);
        },
      }),
    );
    assert.throws(
      () => port.getRepositoryFileBytesAtRef('o', 'r', 'f', 'main'),
      Error,
      JSON.stringify(entry),
    );
    assert.equal(rawCalls, 0, JSON.stringify(entry));
  }
});

test('getRepositoryFileBytesAtRef reads a listed entry from a 1000-entry listing, and fails closed on an absent name (#5341)', () => {
  const entries = Array.from({ length: 1000 }, (_, index) =>
    listingEntry(`f${index}.txt`, Buffer.from(`${index}`)),
  );
  let rawCalls = 0;
  const present = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => listingText(entries),
      ghBytesUnbounded: () => {
        rawCalls += 1;
        return Buffer.from('1');
      },
    }),
  );
  assert.deepEqual(
    present.getRepositoryFileBytesAtRef('o', 'r', 'f1.txt', 'main'),
    { outcome: 'ok', bytes: Buffer.from('1') },
  );
  assert.equal(rawCalls, 1);

  rawCalls = 0;
  const absent = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => listingText(entries),
      ghBytesUnbounded: () => {
        rawCalls += 1;
        return Buffer.alloc(0);
      },
    }),
  );
  assert.throws(() =>
    absent.getRepositoryFileBytesAtRef('o', 'r', 'not-listed.txt', 'main'),
  );
  assert.equal(rawCalls, 0);
});

function truncatedRootFake(
  pathRequestError: Error | null,
  pathRequests: string[],
  rawCalls: { count: number },
  entries: Record<string, unknown>[],
) {
  return fakeDeps({
    ghText: (args) => {
      const endpoint = String(args[1]);
      if (endpoint.startsWith('repos/o/r/contents?ref=')) {
        return listingText(entries);
      }
      pathRequests.push(endpoint);
      if (pathRequestError !== null) throw pathRequestError;
      return JSON.stringify(listingEntry('not-listed.txt', Buffer.from('x')));
    },
    ghBytesUnbounded: () => {
      rawCalls.count += 1;
      return Buffer.from('x');
    },
  });
}

test('getRepositoryFileBytesAtRef reports a name that a 1000-entry listing drops as not-found when its path request is 404 (#5342)', () => {
  // A long listing can drop the name, so the path request answers for the name
  // itself. Its 404 proves the file is absent, and no raw request is made.
  const entries = Array.from({ length: 1000 }, (_, index) =>
    listingEntry(`f${index}.txt`, Buffer.from(`${index}`)),
  );
  const pathRequests: string[] = [];
  const rawCalls = { count: 0 };
  const port = createGithubProviderAdapter(
    'o',
    'r',
    truncatedRootFake(missingDirectoryError(), pathRequests, rawCalls, entries),
  );
  assert.deepEqual(
    port.getRepositoryFileBytesAtRef('o', 'r', 'not-listed.txt', 'main'),
    { outcome: 'not-found' },
  );
  assert.deepEqual(pathRequests, [
    'repos/o/r/contents/not-listed.txt?ref=main',
  ]);
  assert.equal(rawCalls.count, 0);
});

test('getRepositoryFileBytesAtRef fails closed on a name a 1000-entry listing drops when its path request finds a file (#5342)', () => {
  const entries = Array.from({ length: 1000 }, (_, index) =>
    listingEntry(`f${index}.txt`, Buffer.from(`${index}`)),
  );
  const pathRequests: string[] = [];
  const rawCalls = { count: 0 };
  const port = createGithubProviderAdapter(
    'o',
    'r',
    truncatedRootFake(null, pathRequests, rawCalls, entries),
  );
  assert.throws(
    () => port.getRepositoryFileBytesAtRef('o', 'r', 'not-listed.txt', 'main'),
    /may be truncated at 1000 entries/u,
  );
  assert.equal(pathRequests.length, 1);
  assert.equal(rawCalls.count, 0);
});

test('getRepositoryFileBytesAtRef fails closed on a 1000-entry listing when the path request fails for another reason (#5342)', () => {
  const entries = Array.from({ length: 1000 }, (_, index) =>
    listingEntry(`f${index}.txt`, Buffer.from(`${index}`)),
  );
  const serverError = new Error('HTTP 500') as Error & { stderr?: string };
  serverError.stderr = 'gh: Server Error (HTTP 500)';
  const pathRequests: string[] = [];
  const rawCalls = { count: 0 };
  const port = createGithubProviderAdapter(
    'o',
    'r',
    truncatedRootFake(serverError, pathRequests, rawCalls, entries),
  );
  assert.throws(
    () => port.getRepositoryFileBytesAtRef('o', 'r', 'not-listed.txt', 'main'),
    /may be truncated at 1000 entries/u,
  );
  assert.equal(rawCalls.count, 0);
});

test('getRepositoryFileBytesAtRef returns not-a-file for a submodule that GitHub lists as a file (#5341)', () => {
  let rawCalls = 0;
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () =>
        listingText([
          {
            name: 'vendor',
            type: 'file',
            size: 0,
            sha: 'a'.repeat(40),
            submodule_git_url: 'https://example.com/vendor.git',
          },
        ]),
      ghBytesUnbounded: () => {
        rawCalls += 1;
        return Buffer.alloc(0);
      },
    }),
  );
  assert.deepEqual(
    port.getRepositoryFileBytesAtRef('o', 'r', 'vendor', 'main'),
    { outcome: 'not-a-file' },
  );
  assert.equal(rawCalls, 0);
});

test('getRepositoryFileBytesAtRef throws when the raw request fails (#5341)', () => {
  // A name with characters that need URL encoding, so the encoded endpoint
  // and the unencoded path cannot be confused in the message.
  const path = 'a?b#c d.txt';
  const rawFailure = missingDirectoryError();
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => listingText([listingEntry(path, Buffer.from('x'))]),
      ghBytesUnbounded: () => {
        throw rawFailure;
      },
    }),
  );
  assert.throws(
    () => port.getRepositoryFileBytesAtRef('o', 'r', path, 'main'),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes(path) &&
      error.message.includes(encodeURIComponent(path)) === false &&
      error.cause === rawFailure,
  );
});

test('getRepositoryFileBytesAtRef throws, naming the path, when the raw body is empty for a non-zero size', () => {
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => listingText([listingEntry('empty.txt', Buffer.from('x'))]),
      ghBytesUnbounded: () => Buffer.alloc(0),
    }),
  );
  assert.throws(
    () => port.getRepositoryFileBytesAtRef('o', 'r', 'empty.txt', 'main'),
    /empty\.txt/,
  );
});

test('getRepositoryFileBytesAtRef throws, naming the path, when the blob hash differs from the listing sha (#5341)', () => {
  const stored = Buffer.from('stored bytes');
  const served = Buffer.from('served bytes');
  const port = createGithubProviderAdapter(
    'o',
    'r',
    fakeDeps({
      ghText: () => listingText([listingEntry('served.txt', stored)]),
      ghBytesUnbounded: () => served,
    }),
  );
  assert.throws(
    () => port.getRepositoryFileBytesAtRef('o', 'r', 'dir/served.txt', 'main'),
    /dir\/served\.txt/,
  );
});
