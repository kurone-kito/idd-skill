import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

import {
  ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN,
  ADVISORY_CONVERGENCE_WORKFLOW_PATH,
  collectFromGitHub,
  computeAdvisoryConvergenceVerdict,
  parseArgs,
  SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
  SELF_REFERENTIAL_WAIVER_JOB_ID,
  SELF_REFERENTIAL_WAIVER_POST_STEP_NAME,
} from '../src/scripts/advisory-convergence.mts';
import { DEFAULT_ADVISORY_TERMINAL_WINDOW_MINUTES } from '../src/scripts/advisory-wait-policy.mts';
import { readAdvisoryWaitState } from '../src/scripts/advisory-wait-state.mts';
import type { ChangedFilesRecord } from '../src/scripts/low-risk-tier-files.mts';
import {
  digestExternalCheckWaiverMarkerBody,
  renderExternalCheckWaiverComment,
  renderReviewReplyStamp,
} from '../src/scripts/marker-helpers.mts';
import { createFakeProviderAdapter } from '../src/scripts/provider-adapter-fake.mts';
import type { ProviderPort } from '../src/scripts/provider-port.mts';
import { stubExecutable } from './test-utils.mts';

// ---------------------------------------------------------------------------
// Fake-provider collection wiring (#2267 AC4: "unit tests exercise the
// PR-facing state machine with a fake provider ... including unsupported
// capability, and explicit advisory not_applicable ... without network
// access"). collectFromGitHub is the one function in this file that talks
// to a provider at all; runAdvisoryConvergence's own tests inject their own
// deps.collect and never exercise it. This suite drives it in-process
// against createFakeProviderAdapter via its createPort injection seam --
// zero gh subprocess, zero network -- covering the two scenarios this
// commit's new capability-coercion wiring can produce (an
// advisory-review-unsupported provider forcing reviewPolicy to
// 'no-advisory', and a fully-supported provider leaving it untouched), plus
// one assertion that a Copilot-authored unresolved thread survives the
// listChangeRequestReviewThreadsWithAuthorType -> ReviewThreadPayload shim
// this migration introduced. The pure computeAdvisoryConvergenceVerdict
// state machine itself is already covered exhaustively by
// tests/advisory-convergence.test.mts's own direct unit tests.
// ---------------------------------------------------------------------------

const PR_NUMBER = 42;

function withHermeticCwd<T>(run: () => T): T {
  const cwdRoot = mkdtempSync(join(tmpdir(), 'idd-advisory-convergence-fake-'));
  const originalCwd = process.cwd();
  try {
    // collectFromGitHub resolves every policy read (.github/idd/config.json)
    // relative to process.cwd(), not this script's location -- an unpatched
    // cwd would read this repo's own live config during the test (same
    // rationale as pre-merge-readiness-collection-smoke.test.mts's own
    // empty-cwd fixture).
    process.chdir(cwdRoot);
    return run();
  } finally {
    process.chdir(originalCwd);
    rmSync(cwdRoot, { recursive: true, force: true });
  }
}

function baseFixture() {
  return {
    changeRequestConvergenceViews: {
      [PR_NUMBER]: {
        headSha: 'a'.repeat(40),
        headRefName: 'issue/42-example',
        authorLogin: 'author-user',
        url: `https://github.com/o/r/pull/${PR_NUMBER}`,
        closingIssuesReferences: [],
      },
    },
    reviewsWithHeadCommitDate: {
      [PR_NUMBER]: { reviews: [], headCommittedAt: '2026-07-31T23:00:00Z' },
    },
  };
}

test('collectFromGitHub against a fake provider without advisory-review support coerces reviewPolicy to no-advisory', () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      capabilityDeclarations: [
        { group: 'advisory-review', requirement: 'optional', supported: false },
      ],
    });

    const { options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.equal(options.reviewPolicy, 'no-advisory');
  });
});

test('collectFromGitHub against a fake provider with every capability supported (the GitHub adapter posture) never coerces reviewPolicy', () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter(baseFixture());

    const { options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    // No .github/idd/config.json under the hermetic cwd, so rawConfig has
    // no reviewPolicy of its own either -- this asserts the capability
    // check itself stays inert (never forces 'no-advisory'), not merely
    // that some other default happened to already be 'no-advisory'.
    assert.notEqual(options.reviewPolicy, 'no-advisory');
  });
});

test('collectFromGitHub threads a Copilot-authored unresolved thread through listChangeRequestReviewThreadsWithAuthorType, with no gh process spawned', () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      reviewThreadsWithAuthorType: {
        [PR_NUMBER]: [
          {
            id: 'RT_1',
            isResolved: false,
            comments: [
              {
                body: 'please address this',
                createdAt: '2026-07-31T09:00:00Z',
                updatedAt: '2026-07-31T09:00:00Z',
                authorLogin: 'copilot',
                authorTypename: 'Bot',
                pullRequestReviewId: null,
              },
            ],
          },
        ],
      },
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.equal(inputs.threads?.length, 1);
    const [thread] = inputs.threads ?? [];
    assert.equal(thread.id, 'RT_1');
    assert.equal(thread.isResolved, false);
    assert.equal(thread.comments?.nodes[0]?.author?.login, 'copilot');
    assert.equal(thread.comments?.nodes[0]?.author?.__typename, 'Bot');
  });
});

test('collectFromGitHub threads a resolver login through to the verdict: an Awaiting thread that Copilot resolved still blocks, and a maintainer who resolved it does not (Q1, #5546)', () => {
  withHermeticCwd(() => {
    const awaitingBody = `**Awaiting maintainer decision** — the rest is open.\n\n${renderReviewReplyStamp()}`;
    const verdictFor = (resolvedByLogin: string | null) => {
      const port = createFakeProviderAdapter({
        ...baseFixture(),
        viewerLogin: 'idd-bot',
        // Copilot's review of the current head, so only the thread clause can
        // hold the verdict back.
        reviewsWithHeadCommitDate: {
          [PR_NUMBER]: {
            reviews: [
              {
                id: 'PRR_head',
                authorLogin: COPILOT_BOT,
                authorTypename: 'Bot',
                submittedAt: '2026-07-31T23:30:00Z',
                commitId: 'a'.repeat(40),
                commentCount: 1,
                body: '',
                state: 'COMMENTED',
              },
            ],
            headCommittedAt: '2026-07-31T23:00:00Z',
          },
        },
        reviewThreadsWithAuthorType: {
          [PR_NUMBER]: [
            {
              id: 'RT_awaiting',
              isResolved: true,
              resolvedByLogin,
              comments: [
                {
                  body: 'a forged receipt can name a user file',
                  createdAt: '2026-07-31T09:00:00Z',
                  updatedAt: '2026-07-31T09:00:00Z',
                  authorLogin: COPILOT_BOT,
                  authorTypename: 'Bot',
                  pullRequestReviewId: 'PRR_head',
                },
                {
                  body: awaitingBody,
                  createdAt: '2026-07-31T10:00:00Z',
                  updatedAt: '2026-07-31T10:00:00Z',
                  authorLogin: 'idd-bot',
                  authorTypename: 'User',
                  pullRequestReviewId: null,
                },
              ],
            },
          ],
        },
        collaboratorPermissions: {
          'maintainer-a': {
            outcome: 'found',
            permission: 'maintain',
            roleName: 'maintain',
          },
        },
      });
      const { inputs, options } = collectFromGitHub(
        parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
        () => port,
        { readChangedFiles: () => null },
      );
      return {
        inputs,
        verdict: computeAdvisoryConvergenceVerdict(inputs, options),
      };
    };

    const copilot = verdictFor('Copilot');
    assert.equal(copilot.inputs.threads?.[0]?.resolvedBy?.login, 'Copilot');
    assert.equal(copilot.verdict.threads.satisfied, false);
    assert.deepEqual(copilot.verdict.threads.blockingIds, ['RT_awaiting']);
    assert.deepEqual(copilot.verdict.threads.pendingDecisionIds, [
      'RT_awaiting',
    ]);
    assert.equal(copilot.verdict.converged, false);
    assert.equal(copilot.verdict.ready, false);

    const unknown = verdictFor(null);
    assert.equal(unknown.inputs.threads?.[0]?.resolvedBy, null);
    assert.deepEqual(unknown.verdict.threads.blockingIds, ['RT_awaiting']);

    const maintainer = verdictFor('maintainer-a');
    assert.equal(
      maintainer.inputs.threads?.[0]?.resolvedBy?.login,
      'maintainer-a',
    );
    assert.deepEqual(maintainer.verdict.threads.blockingIds, []);
    assert.equal(maintainer.verdict.threads.satisfied, true);
  });
});

test('collectFromGitHub retries one transient getChangeRequestConvergenceView failure, then succeeds (#2459)', () => {
  withHermeticCwd(() => {
    const realPort = createFakeProviderAdapter(baseFixture());
    let calls = 0;
    const flakyPort = {
      ...realPort,
      getChangeRequestConvergenceView(number: number) {
        calls += 1;
        if (calls === 1) {
          throw new Error('connection reset by peer');
        }
        return realPort.getChangeRequestConvergenceView(number);
      },
    };

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => flakyPort,
      { readChangedFiles: () => null },
    );

    // Retried past the transient failure instead of crashing the whole
    // collection: the second (real) call succeeded, and its data made it
    // all the way into the returned inputs.
    assert.equal(calls, 2);
    assert.equal(inputs.prHeadSha, 'a'.repeat(40));
  });
});

test('collectFromGitHub retries one transient repository-lookup failure with an injected resolver and sleep (#4110)', () => {
  withHermeticCwd(() => {
    const realPort = createFakeProviderAdapter(baseFixture());
    const lookups: string[] = [];
    const sleeps: number[] = [];
    const created: string[] = [];
    // No --owner or --repo, so collection must take the repository from the
    // injected resolver, which fails once with no HTTP status (the transient
    // class the retry helper retries) and then succeeds.
    const resolveRepository = () => {
      lookups.push('lookup');
      if (lookups.length === 1) {
        throw new Error('spawnSync gh ETIMEDOUT');
      }
      return { owner: 'o', repo: 'r' };
    };

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER)]),
      (owner, repo) => {
        created.push(`${owner}/${repo}`);
        return realPort;
      },
      {
        resolveRepository,
        sleep: (ms) => sleeps.push(ms),
        readChangedFiles: () => null,
      },
    );

    // Two lookups: the failed one and the retry. The injected sleep ran once
    // in place of the real blocking sleep, and the port was built for the
    // resolved pair.
    assert.equal(lookups.length, 2);
    assert.equal(sleeps.length, 1);
    assert.deepEqual(created, ['o/r']);
    assert.equal(inputs.prHeadSha, 'a'.repeat(40));
  });
});

test('collectFromGitHub without deps takes the repository from the shared resolver (#4110)', () => {
  withHermeticCwd(() => {
    const realPort = createFakeProviderAdapter(baseFixture());
    const created: string[] = [];
    // The production wiring inside Actions: no deps, so the default resolver
    // answers from GITHUB_REPOSITORY with no gh process, because this checkout's
    // origin names the same repository. The outer values are restored.
    execFileSync('git', ['init', '-q', process.cwd()], { stdio: 'ignore' });
    execFileSync(
      'git',
      [
        '-C',
        process.cwd(),
        'remote',
        'add',
        'origin',
        'https://github.com/env/variable.git',
      ],
      { stdio: 'ignore' },
    );
    // The host variables are isolated too, so a runner's own GH_HOST or GHES
    // server URL cannot change which host the origin is compared with.
    const saved = {
      GITHUB_ACTIONS: process.env.GITHUB_ACTIONS,
      GITHUB_REPOSITORY: process.env.GITHUB_REPOSITORY,
      GITHUB_SERVER_URL: process.env.GITHUB_SERVER_URL,
      GH_HOST: process.env.GH_HOST,
      GH_REPO: process.env.GH_REPO,
    };
    delete process.env.GH_REPO;
    delete process.env.GH_HOST;
    delete process.env.GITHUB_SERVER_URL;
    process.env.GITHUB_ACTIONS = 'true';
    process.env.GITHUB_REPOSITORY = 'env/variable';
    try {
      const { inputs } = collectFromGitHub(
        parseArgs(['--pr', String(PR_NUMBER)]),
        (owner, repo) => {
          created.push(`${owner}/${repo}`);
          return realPort;
        },
        { readChangedFiles: () => null },
      );
      assert.deepEqual(created, ['env/variable']);
      assert.equal(inputs.prHeadSha, 'a'.repeat(40));
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

test('collectFromGitHub does not retry a definitive 404 from getChangeRequestConvergenceView (#2459)', () => {
  withHermeticCwd(() => {
    const realPort = createFakeProviderAdapter(baseFixture());
    let calls = 0;
    const notFound = Object.assign(new Error('gh: Not Found (HTTP 404)'), {
      stderr: 'gh: Not Found (HTTP 404)',
    });
    const missingPort = {
      ...realPort,
      getChangeRequestConvergenceView(_number: number) {
        calls += 1;
        throw notFound;
      },
    };

    assert.throws(
      () =>
        collectFromGitHub(
          parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
          () => missingPort,
          { readChangedFiles: () => null },
        ),
      notFound,
    );
    // A permanent 404 rethrows on the first attempt -- no wasted retry
    // budget on a failure a retry cannot fix.
    assert.equal(calls, 1);
  });
});

test('collectFromGitHub falls back to the default terminal window when advisoryWait is schema-invalid for an UNRELATED reason (#2554, Copilot review PR #2564 round 3)', () => {
  withHermeticCwd(() => {
    mkdirSync(join('.github', 'idd'), { recursive: true });
    // `terminalWindow` itself is a syntactically valid duration string, but
    // the unknown `notARealKey` field violates the advisoryWait section's
    // `additionalProperties: false` schema, which must invalidate the WHOLE
    // section per this file's `readAdvisoryTerminalWindowMinutes()`-style
    // validate-or-default contract. Before #2554's fix, `terminalWindow`
    // fed straight into the pure resolveEffectiveAdvisoryTerminalWindow-
    // Minutes with no such gate, so this syntactically-valid-looking value
    // leaked through as 120 instead of falling back to the 720 default the
    // section's own invalidity should have forced.
    writeFileSync(
      join('.github', 'idd', 'config.json'),
      JSON.stringify({
        advisoryWait: { terminalWindow: 'PT2H', notARealKey: 'x' },
      }),
      'utf8',
    );
    const port = createFakeProviderAdapter(baseFixture());

    const { options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.equal(
      options.terminalWindowMinutes,
      DEFAULT_ADVISORY_TERMINAL_WINDOW_MINUTES,
    );
  });
});

test('collectFromGitHub derives loop membership for a none waiver (kurone-kito/idd-skill#3330)', () => {
  withHermeticCwd(() => {
    const claimlessPort = createFakeProviderAdapter(baseFixture());
    const claimless = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => claimlessPort,
      { readChangedFiles: () => null },
    );
    assert.equal(claimless.inputs.loopMembership, 'out-of-loop-claimless');

    const inLoopPort = createFakeProviderAdapter({
      ...baseFixture(),
      changeRequestConvergenceViews: {
        [PR_NUMBER]: {
          ...baseFixture().changeRequestConvergenceViews[PR_NUMBER],
          closingIssuesReferences: [{ number: 7 }],
        },
      },
      comments: { 7: [] },
    });
    const inLoop = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => inLoopPort,
      { readChangedFiles: () => null },
    );
    assert.equal(inLoop.inputs.loopMembership, 'in-loop');
  });
});

// ---------------------------------------------------------------------------
// self-referential-bootstrap-auto waiver run-id resolution
// (kurone-kito/idd-skill#2657): collectFromGitHub is the only place this
// gate performs the `GET /repos/{owner}/{repo}/actions/runs/{run-id}`
// lookup a candidate marker's `run-id:` field names -- exercised here
// end-to-end against the fake provider's `workflowRuns` fixture, with the
// actual trust verdict covered by the pure computeAdvisoryConvergenceVerdict
// unit tests in advisory-convergence.test.mts.
// ---------------------------------------------------------------------------

const RUN_ID = '999';
const HEAD_SHA = 'a'.repeat(40);

function autoWaiverComment() {
  return {
    id: 1,
    body: renderExternalCheckWaiverComment({
      agentId: 'github-actions-bot',
      // kurone-kito/idd-skill#2912 (round 2): 'none', not an arbitrary
      // claim id -- the end-to-end tests below compute a verdict with
      // `claimEvents: []` (no active claim resolves), and the sentinel is
      // the only claimId that satisfies claim-binding when
      // `activeClaimId` is empty (protocol-helpers.mts's
      // `claimBindingSatisfied`). A non-'none' claimId there would make
      // every marker fail claim-binding before the artifact-binding
      // check under test is ever reached.
      claimId: 'none',
      headSha: HEAD_SHA,
      checkSelector: 'idd-advisory-convergence',
      reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
      // kurone-kito/idd-skill#2912 (round 2): within the default
      // `ciGate.externalCheckWaivers.maxValidity` window (`PT24H`) of
      // `createdAt` below -- `summarizeExternalCheckWaivers` re-checks
      // `expiresAt - createdAt` against that window at consume time
      // regardless of how far `expiresAt` sits from the CURRENT wall
      // clock, so a far-future `expiresAt` (e.g. year 2099) with a fixed
      // 2026 `createdAt` classifies as `expired` there, never reaching
      // `.valid` at all -- silently short-circuiting every end-to-end
      // verdict test in this file to `autoWaiverValid: false` for the
      // WRONG reason regardless of the artifact-binding mechanism under
      // test. The end-to-end tests below pin `options.now` near
      // `createdAt` (not real wall-clock time) so this stays valid
      // there too.
      expiresAt: '2026-07-31T20:00:00Z',
      actor: 'github-actions[bot]',
      runId: RUN_ID,
    }),
    createdAt: '2026-07-31T09:00:00Z',
    updatedAt: '2026-07-31T09:00:00Z',
    authorLogin: 'github-actions[bot]',
    // #3246: unedited by construction -- this fixture models a
    // freshly-posted marker, never a rewritten one.
    lastEditedAt: null,
  };
}

test("collectFromGitHub resolves a candidate self-referential-bootstrap-auto marker's run-id against the runs API (accepted shape)", () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [autoWaiverComment()] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
    });

    const { inputs, options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunLookups?.[RUN_ID], {
      path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
      headSha: HEAD_SHA,
      repositoryFullName: 'o/r',
      event: 'pull_request_target',
    });
    assert.equal(options.repositoryFullName, 'o/r');
  });
});

test('collectFromGitHub fetches and threads listChangeRequestChangedFiles into inputs.changedFilePaths when a candidate auto-waiver marker is present (Codex review, PR #2895: independent allowlist verification)', () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [autoWaiverComment()] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      changedFiles: {
        [PR_NUMBER]: [ADVISORY_CONVERGENCE_WORKFLOW_PATH, 'README.md'],
      },
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.changedFilePaths, [
      ADVISORY_CONVERGENCE_WORKFLOW_PATH,
      'README.md',
    ]);
  });
});

test('collectFromGitHub also merges listChangeRequestRenamedFromPaths into inputs.changedFilePaths (Codex review, PR #2895, round 12)', () => {
  // listChangeRequestChangedFiles no longer includes a renamed file's OLD
  // path (round 12 split it out to stop polluting CODEOWNERS resolution),
  // but this specific allowlist check still needs it -- collectFromGitHub
  // must fetch and concatenate listChangeRequestRenamedFromPaths too, or a
  // rename-shaped checker repair away from an allowlisted path would go
  // unrecognized here again.
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [autoWaiverComment()] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      changedFiles: {
        [PR_NUMBER]: ['src/scripts/renamed-checker.mts', 'README.md'],
      },
      renamedFromPaths: {
        [PR_NUMBER]: [ADVISORY_CONVERGENCE_WORKFLOW_PATH],
      },
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.changedFilePaths, [
      'src/scripts/renamed-checker.mts',
      'README.md',
      ADVISORY_CONVERGENCE_WORKFLOW_PATH,
    ]);
  });
});

test('collectFromGitHub never fetches listChangeRequestChangedFiles when no candidate auto-waiver marker is present (no wasted API call)', () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [] },
      // No `changedFiles` fixture entry -- the fake adapter would return
      // `[]` regardless, so this only proves the field stays `undefined`
      // when there is nothing to verify, not that the call was skipped.
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.equal(inputs.changedFilePaths, undefined);
  });
});

// kurone-kito/idd-skill#4015: a trusted approval of a decision-rule diff
// must count even when no auto-waiver marker was posted, so the collector
// fetches the changed files for it and passes the configured
// trustedMarkerActors list (never the widened marker-trust set) as the
// approver list.
function decisionRuleApprovalFixture(approver: string) {
  const head = 'a'.repeat(40);
  return createFakeProviderAdapter({
    ...baseFixture(),
    reviewsWithHeadCommitDate: {
      [PR_NUMBER]: {
        reviews: [
          {
            id: 'PRR_maint',
            authorLogin: approver,
            authorTypename: 'User',
            submittedAt: '2026-07-31T23:30:00Z',
            commitId: head,
            commentCount: 0,
            body: '',
            state: 'APPROVED',
          },
        ],
        headCommittedAt: '2026-07-31T23:00:00Z',
      },
    },
    comments: { [PR_NUMBER]: [] },
    changedFiles: {
      [PR_NUMBER]: ['src/scripts/advisory-convergence.mts'],
    },
  });
}

test('#4015: collectFromGitHub fetches changed files for a trusted approval with no auto-waiver marker', () => {
  withHermeticCwd(() => {
    const port = decisionRuleApprovalFixture('maint');
    const { inputs, options } = collectFromGitHub(
      parseArgs([
        '--pr',
        String(PR_NUMBER),
        '--owner',
        'kurone-kito',
        '--repo',
        'idd-skill',
        '--trusted-marker-logins',
        'maint',
      ]),
      () => port,
      { readChangedFiles: () => null },
    );
    assert.deepEqual(inputs.changedFilePaths, [
      'src/scripts/advisory-convergence.mts',
    ]);
    assert.deepEqual(options.decisionRuleApproverLogins, ['maint']);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.waiver.decisionRuleFilesTouched, true);
    assert.equal(verdict.waiver.decisionRuleApprovalValid, true);
    assert.equal(verdict.ready, true);
  });
});

test('#4015: collectFromGitHub skips the changed-file fetch for a trusted approval in an adopter repository', () => {
  withHermeticCwd(() => {
    const port = decisionRuleApprovalFixture('maint');
    const { inputs } = collectFromGitHub(
      parseArgs([
        '--pr',
        String(PR_NUMBER),
        '--owner',
        'o',
        '--repo',
        'r',
        '--trusted-marker-logins',
        'maint',
      ]),
      () => port,
      { readChangedFiles: () => null },
    );
    assert.equal(inputs.changedFilePaths, undefined);
  });
});

test('#4015: collectFromGitHub fetches changed files in the source repository even without a trusted approval', () => {
  withHermeticCwd(() => {
    const port = decisionRuleApprovalFixture('someone-else');
    const { inputs, options } = collectFromGitHub(
      parseArgs([
        '--pr',
        String(PR_NUMBER),
        '--owner',
        'kurone-kito',
        '--repo',
        'idd-skill',
        '--trusted-marker-logins',
        'maint',
      ]),
      () => port,
      { readChangedFiles: () => null },
    );
    assert.deepEqual(inputs.changedFilePaths, [
      'src/scripts/advisory-convergence.mts',
    ]);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.waiver.decisionRuleFilesTouched, true);
    assert.equal(verdict.waiver.decisionRuleApprovalValid, false);
    assert.equal(verdict.ready, false);
  });
});

test('collectFromGitHub resolves a candidate run-id lookup failure to an {error} entry instead of crashing the whole collection', () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [autoWaiverComment()] },
      // No `workflowRuns` fixture entry for RUN_ID -- the fake adapter
      // throws "no workflow-run fixture for ..." on lookup, matching the
      // real adapter's own no-catch, throw-on-failure contract for an
      // unresolvable run.
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    const lookup = inputs.autoWaiverRunLookups?.[RUN_ID];
    assert.ok(lookup && 'error' in lookup && lookup.error.length > 0);
  });
});

test('collectFromGitHub never looks up a run id for a comment that is not this waiver kind (no wasted API calls)', () => {
  withHermeticCwd(() => {
    const ordinaryWaiver = {
      id: 2,
      body: renderExternalCheckWaiverComment({
        agentId: 'kurone-kito',
        claimId: 'claim-abc',
        headSha: HEAD_SHA,
        checkSelector: 'CodeRabbit',
        reason: 'rate limit',
        expiresAt: '2099-01-01T00:00:00Z',
        actor: 'kurone-kito',
      }),
      createdAt: '2026-07-31T09:00:00Z',
      updatedAt: '2026-07-31T09:00:00Z',
      authorLogin: 'kurone-kito',
    };
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [ordinaryWaiver] },
      // No `workflowRuns` fixture at all -- any lookup attempt would throw.
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunLookups, {});
  });
});

test('collectFromGitHub never looks up a run id from a non-github-actions[bot] author, even with the exact reason token (Copilot review, PR #2895: rate-limit exhaustion guard)', () => {
  withHermeticCwd(() => {
    // Same reason token and run-id shape as a genuine auto-waiver marker,
    // but authored by an arbitrary commenter -- without the author check,
    // this would cost one Actions-run API lookup per such comment on
    // every assert invocation, a cheap way to drain the repository-shared
    // GITHUB_TOKEN rate-limit budget. No `workflowRuns` fixture exists, so
    // an attempted lookup would throw and this test would fail with that
    // exception instead of the assertion below.
    const impostor = {
      id: 3,
      body: renderExternalCheckWaiverComment({
        agentId: 'someone',
        claimId: 'claim-abc',
        headSha: HEAD_SHA,
        checkSelector: 'idd-advisory-convergence',
        reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
        expiresAt: '2099-01-01T00:00:00Z',
        actor: 'not-github-actions',
        runId: RUN_ID,
      }),
      createdAt: '2026-07-31T09:00:00Z',
      updatedAt: '2026-07-31T09:00:00Z',
      authorLogin: 'not-github-actions',
    };
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [impostor] },
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunLookups, {});
  });
});

test("collectFromGitHub never looks up a run id whose own marker HEAD does not match this PR's current HEAD (Codex review, PR #2895, round 5)", () => {
  withHermeticCwd(() => {
    // Correct author, reason, and run-id shape -- only the bound HEAD is
    // wrong. Without a local HEAD pre-filter this would still cost an
    // Actions-run lookup; the authoritative HEAD check inside
    // computeAdvisoryConvergenceVerdict already rejects it later, but by
    // then the API call (and its rate-limit cost) has already happened.
    const wrongHeadMarker = {
      id: 4,
      body: renderExternalCheckWaiverComment({
        agentId: 'github-actions-bot',
        claimId: 'claim-abc',
        headSha: 'b'.repeat(40),
        checkSelector: 'idd-advisory-convergence',
        reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
        expiresAt: '2099-01-01T00:00:00Z',
        actor: 'github-actions[bot]',
        runId: RUN_ID,
      }),
      createdAt: '2026-07-31T09:00:00Z',
      updatedAt: '2026-07-31T09:00:00Z',
      authorLogin: 'github-actions[bot]',
    };
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [wrongHeadMarker] },
      // No `workflowRuns` fixture at all -- any lookup attempt would throw.
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunLookups, {});
  });
});

test('collectFromGitHub bounds the number of run-id lookups, keeping only the earliest candidates by createdAt (Codex review, PR #2895, rounds 5-6: DoS-via-comment-flood guard)', () => {
  withHermeticCwd(() => {
    // Twenty-five distinct, otherwise-fully-valid, same-HEAD candidates --
    // more than the 20-lookup cap -- a same-repository PR-authored
    // pull_request workflow with issues: write is not fork-restricted and
    // could post arbitrarily many of these. Only a hard cap on lookup
    // COUNT closes this, independent of the HEAD/author filters above (a
    // flood could still share this PR's own real HEAD, which this
    // scenario deliberately does).
    const candidateCount = 25;
    // 1-based -- a real GitHub Actions run id is never "0" (Copilot
    // review, PR #2895: `collectFromGitHub` now validates each candidate's
    // `run-id:` token as a canonical positive integer, `min: 1`, before it
    // is eligible for lookup at all, matching `ci-wait-policy.mts`'s own
    // `--run-id` shape).
    const comments = Array.from({ length: candidateCount }, (_, index) => ({
      id: 100 + index,
      body: renderExternalCheckWaiverComment({
        agentId: 'github-actions-bot',
        claimId: 'claim-abc',
        headSha: HEAD_SHA,
        checkSelector: 'idd-advisory-convergence',
        reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
        expiresAt: '2099-01-01T00:00:00Z',
        actor: 'github-actions[bot]',
        runId: String(index + 1),
      }),
      // Ascending createdAt -- the earliest twenty (run ids "1".."20") are
      // the ones a bound respecting earliest-wins must keep.
      createdAt: `2026-07-31T09:00:${String(index).padStart(2, '0')}Z`,
      updatedAt: `2026-07-31T09:00:${String(index).padStart(2, '0')}Z`,
      authorLogin: 'github-actions[bot]',
    }));
    const workflowRuns: Record<string, unknown> = {};
    for (let index = 0; index < candidateCount; index += 1) {
      workflowRuns[`o/r/${index + 1}`] = {
        path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
        head_sha: HEAD_SHA,
        head_repository: { full_name: 'o/r' },
        event: 'pull_request_target',
      };
    }
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: comments },
      workflowRuns,
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    const lookedUpRunIds = Object.keys(inputs.autoWaiverRunLookups ?? {})
      .map(Number)
      .sort((left, right) => left - right);
    assert.deepEqual(
      lookedUpRunIds,
      Array.from({ length: 20 }, (_, index) => index + 1),
    );
  });
});

test('collectFromGitHub never counts a wrong-checkSelector marker toward the bounded run-id lookup budget, even with the reserved reason and current HEAD (Copilot review, PR #2895, round 13: budget-exhaustion DoS guard)', () => {
  withHermeticCwd(() => {
    // A same-repository `pull_request`-triggered workflow (runs
    // PR-controlled code, unlike the trusted `pull_request_target` verdict
    // job) could post bot-authored markers with the reserved reason and
    // this PR's real HEAD, but an arbitrary `checkSelector` -- these can
    // never satisfy autoWaiverValid regardless, but before this fix their
    // distinct run ids still consumed the entire 20-slot lookup budget.
    // Twenty such forged candidates (created earliest, so an unfiltered
    // earliest-wins bound would keep exactly them) plus one genuine,
    // later-created marker with the correct selector: the genuine run id
    // must still be looked up.
    const forgedCandidateCount = 20;
    const forgedComments = Array.from(
      { length: forgedCandidateCount },
      (_, index) => ({
        id: 200 + index,
        body: renderExternalCheckWaiverComment({
          agentId: 'github-actions-bot',
          claimId: 'claim-abc',
          headSha: HEAD_SHA,
          checkSelector: 'some-other-check',
          reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
          expiresAt: '2099-01-01T00:00:00Z',
          actor: 'github-actions[bot]',
          runId: String(index + 1),
        }),
        createdAt: `2026-07-31T09:00:${String(index).padStart(2, '0')}Z`,
        updatedAt: `2026-07-31T09:00:${String(index).padStart(2, '0')}Z`,
        authorLogin: 'github-actions[bot]',
      }),
    );
    const genuineRunId = '999';
    const genuineComment = {
      id: 999,
      body: renderExternalCheckWaiverComment({
        agentId: 'github-actions-bot',
        claimId: 'claim-abc',
        headSha: HEAD_SHA,
        checkSelector: 'idd-advisory-convergence',
        reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
        expiresAt: '2099-01-01T00:00:00Z',
        actor: 'github-actions[bot]',
        runId: genuineRunId,
      }),
      // Created LAST -- under the pre-fix earliest-wins bound (with no
      // selector prefilter), the twenty earlier forged candidates alone
      // would already fill the 20-slot budget and crowd this one out.
      createdAt: '2026-07-31T09:01:00Z',
      updatedAt: '2026-07-31T09:01:00Z',
      authorLogin: 'github-actions[bot]',
    };
    const workflowRuns: Record<string, unknown> = {
      [`o/r/${genuineRunId}`]: {
        path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
        head_sha: HEAD_SHA,
        head_repository: { full_name: 'o/r' },
        event: 'pull_request_target',
      },
    };
    // No `workflowRuns` fixture entries for the forged run ids ("1".."20")
    // -- if any of them were still eligible for lookup, the fake adapter
    // would throw on that lookup and this test would fail with that
    // exception rather than the assertion below.
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [...forgedComments, genuineComment] },
      workflowRuns,
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(Object.keys(inputs.autoWaiverRunLookups ?? {}), [
      genuineRunId,
    ]);
    assert.deepEqual(inputs.autoWaiverRunLookups?.[genuineRunId], {
      path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
      headSha: HEAD_SHA,
      repositoryFullName: 'o/r',
      event: 'pull_request_target',
    });
  });
});

test('collectFromGitHub rejects a run-id token that is not a canonical positive integer, never looking it up (Copilot review, PR #2895)', () => {
  withHermeticCwd(() => {
    // renderExternalCheckWaiverComment's own runId normalization only
    // requires a non-whitespace token to round-trip (matching the parser's
    // own `\S+` shape) -- it does not itself require a canonical integer.
    // getWorkflowRun interpolates the token directly into a `gh api` REST
    // path, so a same-repository attacker-authored marker with path syntax
    // in run-id must never reach that call. No `workflowRuns` fixture
    // exists, so an attempted lookup would throw and this test would fail
    // with that exception instead of the assertion below.
    const pathInjectionMarker = {
      id: 5,
      body: renderExternalCheckWaiverComment({
        agentId: 'github-actions-bot',
        claimId: 'claim-abc',
        headSha: HEAD_SHA,
        checkSelector: 'idd-advisory-convergence',
        reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
        expiresAt: '2099-01-01T00:00:00Z',
        actor: 'github-actions[bot]',
        runId: `${RUN_ID}/../../orgs/evil`,
      }),
      createdAt: '2026-07-31T09:00:00Z',
      updatedAt: '2026-07-31T09:00:00Z',
      authorLogin: 'github-actions[bot]',
    };
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [pathInjectionMarker] },
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunLookups, {});
  });
});

// ---------------------------------------------------------------------------
// run-jobs provenance lookup and duplicate-run-id candidate counting
// (kurone-kito/idd-skill#2912): closes the residual bearer-evidence gap
// #2657 round 16 tracked but did not close -- a marker citing a real,
// legitimate run's id must also be proven to have been POSTED by that
// run's own idd-advisory-convergence-self-waiver job, not merely to cite
// a run of the right shape.
// ---------------------------------------------------------------------------

function acceptedRunJobsFixture() {
  return {
    jobs: [
      {
        name: SELF_REFERENTIAL_WAIVER_JOB_ID,
        conclusion: 'success',
        steps: [
          {
            name: SELF_REFERENTIAL_WAIVER_POST_STEP_NAME,
            conclusion: 'success',
            started_at: '2026-07-31T08:59:30Z',
            completed_at: '2026-07-31T09:00:30Z',
          },
        ],
      },
    ],
  };
}

test("collectFromGitHub fetches getWorkflowRunJobs and threads the cited run's self-waiver post-step evidence into inputs.autoWaiverRunJobLookups", () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [autoWaiverComment()] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      workflowRunJobs: { [`o/r/${RUN_ID}`]: acceptedRunJobsFixture() },
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunJobLookups?.[RUN_ID], {
      conclusion: 'success',
      startedAt: '2026-07-31T08:59:30Z',
      completedAt: '2026-07-31T09:00:30Z',
    });
  });
});

test('collectFromGitHub resolves a candidate run-jobs lookup failure to an {error} entry instead of crashing the whole collection', () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [autoWaiverComment()] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      // No `workflowRunJobs` fixture entry -- the fake adapter throws on
      // lookup, matching the real adapter's own no-catch, throw-on-failure
      // contract for an unresolvable run.
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    const lookup = inputs.autoWaiverRunJobLookups?.[RUN_ID];
    assert.ok(lookup && 'error' in lookup && lookup.error.length > 0);
  });
});

test('collectFromGitHub never fetches getWorkflowRunJobs when no candidate auto-waiver marker is present (no wasted API call)', () => {
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [] },
      // No `workflowRunJobs` fixture at all -- any lookup attempt would
      // throw, so a non-empty result below would prove one was attempted.
    });

    const { inputs } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunJobLookups, {});
  });
});

function forgedSiblingComment() {
  return {
    id: 2,
    body: renderExternalCheckWaiverComment({
      agentId: 'github-actions-bot',
      // Same 'none' rationale as autoWaiverComment() above.
      claimId: 'none',
      headSha: HEAD_SHA,
      checkSelector: 'idd-advisory-convergence',
      reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
      // Same maxValidity rationale as autoWaiverComment() above.
      expiresAt: '2026-07-31T20:00:05Z',
      actor: 'github-actions[bot]',
      runId: RUN_ID,
    }),
    createdAt: '2026-07-31T09:00:05Z',
    updatedAt: '2026-07-31T09:00:05Z',
    authorLogin: 'github-actions[bot]',
  };
}

test("end-to-end: a genuine marker whose comment id matches the cited run's own trusted artifact validates the auto-waiver (positive control, kurone-kito/idd-skill#2912, round 2)", () => {
  // Proves the artifact-binding mechanism actually ACCEPTS a genuine
  // marker end to end (collectFromGitHub -> computeAdvisoryConvergenceVerdict),
  // not merely that it rejects forgeries -- a `false` assertion alone
  // cannot distinguish "the mechanism correctly rejected this" from "the
  // mechanism (or the test's own fixture) is broken and rejects
  // everything".
  withHermeticCwd(() => {
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [autoWaiverComment()] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      workflowRunJobs: { [`o/r/${RUN_ID}`]: acceptedRunJobsFixture() },
      workflowRunArtifacts: {
        [`o/r/${RUN_ID}`]: {
          artifacts: [
            {
              name: `idd-self-waiver-marker-1-${digestExternalCheckWaiverMarkerBody(autoWaiverComment().body)}`,
            },
          ],
        },
      },
      changedFiles: { [PR_NUMBER]: [ADVISORY_CONVERGENCE_WORKFLOW_PATH] },
    });

    const { inputs, options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    const verdict = computeAdvisoryConvergenceVerdict(
      { ...inputs, claimEvents: [] },
      {
        ...options,
        // kurone-kito/idd-skill#2912 (round 2): pinned near the fixture
        // markers' own createdAt/expiresAt (2026-07-31), not real
        // wall-clock time -- see autoWaiverComment()'s own doc comment
        // for why an unpinned `now` (whatever `collectFromGitHub`
        // resolved it to, i.e. actual test-run time) would classify
        // these markers `expired` regardless of the mechanism under
        // test.
        now: '2026-07-31T09:05:00Z',
        waiverMode: 'maintainer-authorized',
        waivableSelectors: [
          { selector: 'idd-advisory-convergence', matchMode: 'exact' },
        ],
      },
    );
    assert.equal(verdict.waiver.autoWaiverValid, true);
  });
});

test('end-to-end: collectFromGitHub genuinely resolves comment edit state through its own includeEditState wiring -- a body-edited marker never validates the auto-waiver (kurone-kito/idd-skill#3246, C1 round 2)', () => {
  // Negative-control sibling of the positive-control test above, closing a
  // C1 round-2 gap: every other #3246 test either hand-builds `comments`
  // for computeAdvisoryConvergenceVerdict directly (bypassing
  // collectFromGitHub entirely) or exercises collectFromGitHub without
  // ever asserting on an edit-state-dependent outcome. This test proves
  // collectFromGitHub's own `port.listWorkItemComments(prNumber,
  // {includeEditState: true})` call and its toIssueCommentPayload shim
  // genuinely carry a fixture's lastEditedAt through to the verdict --
  // not merely that the two are syntactically wired, but that a
  // regression dropping `includeEditState` (or the shim's `lastEditedAt`
  // field) would be caught here.
  withHermeticCwd(() => {
    const editedComment = {
      ...autoWaiverComment(),
      // GitHub reports this comment was body-edited after posting.
      lastEditedAt: '2026-07-31T09:02:00Z',
    };
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [editedComment] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      workflowRunJobs: { [`o/r/${RUN_ID}`]: acceptedRunJobsFixture() },
      workflowRunArtifacts: {
        [`o/r/${RUN_ID}`]: {
          artifacts: [
            {
              name: `idd-self-waiver-marker-1-${digestExternalCheckWaiverMarkerBody(editedComment.body)}`,
            },
          ],
        },
      },
      changedFiles: { [PR_NUMBER]: [ADVISORY_CONVERGENCE_WORKFLOW_PATH] },
    });

    const { inputs, options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    // Confirms the wiring itself, independent of the verdict computation
    // below: the fixture's lastEditedAt must have survived
    // collectFromGitHub's own comment normalization.
    const carriedComment = (
      inputs.comments as { id?: unknown; lastEditedAt?: unknown }[]
    ).find((c) => String(c.id) === '1');
    assert.equal(carriedComment?.lastEditedAt, '2026-07-31T09:02:00Z');

    const verdict = computeAdvisoryConvergenceVerdict(
      { ...inputs, claimEvents: [] },
      {
        ...options,
        now: '2026-07-31T09:05:00Z',
        waiverMode: 'maintainer-authorized',
        waivableSelectors: [
          { selector: 'idd-advisory-convergence', matchMode: 'exact' },
        ],
      },
    );
    assert.equal(verdict.waiver.autoWaiverValid, false);
  });
});

test('collectFromGitHub records two distinct comments citing the same run id as two candidates, each carrying its own comment id and body digest (autoWaiverRunIdCandidates); the genuine one still validates despite a forged sibling being present (kurone-kito/idd-skill#2912, round 2, extended round 3)', () => {
  withHermeticCwd(() => {
    const forgedSibling = forgedSiblingComment();
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      comments: { [PR_NUMBER]: [autoWaiverComment(), forgedSibling] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      workflowRunJobs: { [`o/r/${RUN_ID}`]: acceptedRunJobsFixture() },
      // The trusted artifact names ONLY the genuine comment's (id, body
      // digest) pair -- this run's own trusted job posted exactly one
      // comment.
      workflowRunArtifacts: {
        [`o/r/${RUN_ID}`]: {
          artifacts: [
            {
              name: `idd-self-waiver-marker-1-${digestExternalCheckWaiverMarkerBody(autoWaiverComment().body)}`,
            },
          ],
        },
      },
      changedFiles: { [PR_NUMBER]: [ADVISORY_CONVERGENCE_WORKFLOW_PATH] },
    });

    const { inputs, options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunIdCandidates?.[RUN_ID], [
      {
        id: '1',
        createdAt: autoWaiverComment().createdAt,
        bodyDigest: digestExternalCheckWaiverMarkerBody(
          autoWaiverComment().body,
        ),
      },
      {
        id: '2',
        createdAt: forgedSibling.createdAt,
        bodyDigest: digestExternalCheckWaiverMarkerBody(forgedSibling.body),
      },
    ]);
    assert.deepEqual(inputs.autoWaiverRunArtifactBindings?.[RUN_ID], [
      {
        id: '1',
        bodyDigest: digestExternalCheckWaiverMarkerBody(
          autoWaiverComment().body,
        ),
      },
    ]);

    // End-to-end: unlike this file's ROUND-1 mechanism (a bare "no
    // duplicate visible" scan, which fail-closed BOTH markers the moment
    // any second candidate for the same run id existed), round 2's
    // artifact-binding check evaluates each candidate against the
    // trusted set independently -- the genuine marker (id 1, named by
    // the artifact) still validates on its own merits even though a
    // forged sibling (id 2, never named by any artifact) also cites the
    // same run id. This is a deliberate precision improvement: a forged
    // sibling can no longer collaterally deny a genuine marker its
    // auto-waiver, it just never validates itself (see the P1-regression
    // test below for the case that actually matters -- the genuine one
    // deleted, only the forged one surviving).
    const verdict = computeAdvisoryConvergenceVerdict(
      { ...inputs, claimEvents: [] },
      {
        ...options,
        // kurone-kito/idd-skill#2912 (round 2): pinned near the fixture
        // markers' own createdAt/expiresAt (2026-07-31), not real
        // wall-clock time -- see autoWaiverComment()'s own doc comment
        // for why an unpinned `now` (whatever `collectFromGitHub`
        // resolved it to, i.e. actual test-run time) would classify
        // these markers `expired` regardless of the mechanism under
        // test.
        now: '2026-07-31T09:05:00Z',
        waiverMode: 'maintainer-authorized',
        waivableSelectors: [
          { selector: 'idd-advisory-convergence', matchMode: 'exact' },
        ],
      },
    );
    assert.equal(verdict.waiver.autoWaiverValid, true);
  });
});

test('end-to-end: a genuine marker deleted after posting leaves a same-run-id forged sibling rejected, never validating the auto-waiver (kurone-kito/idd-skill#2912, round 2 P1: Codex + Copilot review, PR #2914)', () => {
  withHermeticCwd(() => {
    const forgedSibling = forgedSiblingComment();
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      // The genuine comment (id 1, `autoWaiverComment()`) has been
      // deleted -- `issues: write` permits deleting ANY issue comment on
      // the repository, not only ones the deleting token authored. Only
      // the forged sibling (id 2) is still live.
      comments: { [PR_NUMBER]: [forgedSibling] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      workflowRunJobs: { [`o/r/${RUN_ID}`]: acceptedRunJobsFixture() },
      // The trusted artifact -- uploaded by the run's own trusted job
      // execution, unaffected by the comment's later deletion -- still
      // names the GENUINE (now-deleted) comment's (id, original body
      // digest) pair.
      workflowRunArtifacts: {
        [`o/r/${RUN_ID}`]: {
          artifacts: [
            {
              name: `idd-self-waiver-marker-1-${digestExternalCheckWaiverMarkerBody(autoWaiverComment().body)}`,
            },
          ],
        },
      },
      changedFiles: { [PR_NUMBER]: [ADVISORY_CONVERGENCE_WORKFLOW_PATH] },
    });

    const { inputs, options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    assert.deepEqual(inputs.autoWaiverRunIdCandidates?.[RUN_ID], [
      {
        id: '2',
        createdAt: forgedSibling.createdAt,
        bodyDigest: digestExternalCheckWaiverMarkerBody(forgedSibling.body),
      },
    ]);
    assert.deepEqual(inputs.autoWaiverRunArtifactBindings?.[RUN_ID], [
      {
        id: '1',
        bodyDigest: digestExternalCheckWaiverMarkerBody(
          autoWaiverComment().body,
        ),
      },
    ]);

    const verdict = computeAdvisoryConvergenceVerdict(
      { ...inputs, claimEvents: [] },
      {
        ...options,
        // kurone-kito/idd-skill#2912 (round 2): pinned near the fixture
        // markers' own createdAt/expiresAt (2026-07-31), not real
        // wall-clock time -- see autoWaiverComment()'s own doc comment
        // for why an unpinned `now` (whatever `collectFromGitHub`
        // resolved it to, i.e. actual test-run time) would classify
        // these markers `expired` regardless of the mechanism under
        // test.
        now: '2026-07-31T09:05:00Z',
        waiverMode: 'maintainer-authorized',
        waivableSelectors: [
          { selector: 'idd-advisory-convergence', matchMode: 'exact' },
        ],
      },
    );
    assert.equal(verdict.waiver.autoWaiverValid, false);
  });
});

// kurone-kito/idd-skill#2912 (round 3, Copilot review, PR #2914 round 2):
// SAME id/createdAt as `autoWaiverComment()`, but rendered with a
// different `agentId` -- the one field on an external-check-waiver marker
// no classification/trust condition anywhere in this file's own trust
// chain consumes (see `parsed.agentId`'s absence from every grep hit in
// advisory-convergence.mts/protocol-helpers.mts), so this changes the
// posted body's exact text/digest without ALSO tripping an earlier,
// unrelated rejection (wrong claim/HEAD/reason/run-id) that would mask
// which check actually caused `autoWaiverValid: false` below. Models an
// attacker who edited the genuine, already-artifact-trusted comment in
// place (`issues: write` permits this) rather than deleting it.
function editedGenuineComment() {
  return {
    id: 1,
    body: renderExternalCheckWaiverComment({
      agentId: 'a-different-agent-id',
      claimId: 'none',
      headSha: HEAD_SHA,
      checkSelector: 'idd-advisory-convergence',
      reason: SELF_REFERENTIAL_BOOTSTRAP_AUTO_REASON,
      expiresAt: '2026-07-31T20:00:00Z',
      actor: 'github-actions[bot]',
      runId: RUN_ID,
    }),
    createdAt: '2026-07-31T09:00:00Z',
    updatedAt: '2026-07-31T09:10:00Z',
    authorLogin: 'github-actions[bot]',
  };
}

test('end-to-end: a genuine comment EDITED in place after posting is rejected even though its id and createdAt are unchanged (kurone-kito/idd-skill#2912, round 3 P1: Copilot review, PR #2914 round 2)', () => {
  withHermeticCwd(() => {
    const edited = editedGenuineComment();
    const port = createFakeProviderAdapter({
      ...baseFixture(),
      // The SAME comment id (1) as the genuine marker's own -- only the
      // body has been rewritten in place; the id and createdAt this run's
      // trusted job originally posted with are unchanged.
      comments: { [PR_NUMBER]: [edited] },
      workflowRuns: {
        [`o/r/${RUN_ID}`]: {
          path: ADVISORY_CONVERGENCE_WORKFLOW_PATH,
          head_sha: HEAD_SHA,
          head_repository: { full_name: 'o/r' },
          event: 'pull_request_target',
        },
      },
      workflowRunJobs: { [`o/r/${RUN_ID}`]: acceptedRunJobsFixture() },
      // The trusted artifact still names the digest of the ORIGINAL,
      // genuine body -- uploaded once, immediately after posting, and
      // immutable thereafter; it cannot follow a LATER edit to the live
      // comment.
      workflowRunArtifacts: {
        [`o/r/${RUN_ID}`]: {
          artifacts: [
            {
              name: `idd-self-waiver-marker-1-${digestExternalCheckWaiverMarkerBody(autoWaiverComment().body)}`,
            },
          ],
        },
      },
      changedFiles: { [PR_NUMBER]: [ADVISORY_CONVERGENCE_WORKFLOW_PATH] },
    });

    const { inputs, options } = collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => port,
      { readChangedFiles: () => null },
    );

    // The live candidate's own digest reflects the EDITED body -- never
    // equal to the trusted artifact's ORIGINAL digest, since the two
    // bodies now differ.
    assert.deepEqual(inputs.autoWaiverRunIdCandidates?.[RUN_ID], [
      {
        id: '1',
        createdAt: edited.createdAt,
        bodyDigest: digestExternalCheckWaiverMarkerBody(edited.body),
      },
    ]);
    assert.notEqual(
      inputs.autoWaiverRunIdCandidates?.[RUN_ID]?.[0]?.bodyDigest,
      inputs.autoWaiverRunArtifactBindings?.[RUN_ID]?.[0]?.bodyDigest,
    );

    const verdict = computeAdvisoryConvergenceVerdict(
      { ...inputs, claimEvents: [] },
      {
        ...options,
        now: '2026-07-31T09:05:00Z',
        waiverMode: 'maintainer-authorized',
        waivableSelectors: [
          { selector: 'idd-advisory-convergence', matchMode: 'exact' },
        ],
      },
    );
    assert.equal(verdict.waiver.autoWaiverValid, false);
  });
});

// #3998: advisory convergence judges an issue-only forced handoff against the
// earliest first commit over every open PR that backs the claim, the same as
// the merge gate. collectFromGitHub exposes that time as options.prFirstCommitAt.
const CLAIM_ISSUE = 7;

function withForcedHandoffPolicy<T>(run: () => T): T {
  return withHermeticCwd(() => {
    mkdirSync(join(process.cwd(), '.github', 'idd'), { recursive: true });
    writeFileSync(
      join(process.cwd(), '.github', 'idd', 'config.json'),
      JSON.stringify({
        forcedHandoff: { mode: 'human-gated' },
        trustedMarkerActors: ['kurone-kito', 'maintainer'],
      }),
    );
    return run();
  });
}

function claimIssueComments(scope: 'issue-only' | 'issue-plus-pr') {
  const payload = {
    oldAgentId: 'copilot',
    oldClaimId: 'claim-old',
    newAgentId: 'copilot',
    newClaimId: 'claim-new',
    branch: 'issue/7-task',
    forcedBy: 'maintainer',
    reason: 'handoff',
    timestamp: '2026-05-12T10:01:00Z',
    contextScope: scope,
    ...(scope === 'issue-plus-pr' ? { linkedPr: String(PR_NUMBER) } : {}),
  };
  return [
    {
      id: 1,
      body: '<!-- claimed-by: copilot claim-old supersedes: none 2026-05-12T10:00:00Z branch: issue/7-task -->\n\n_copilot: issue claim — IDD automation marker. Do not edit._',
      createdAt: '2026-05-12T10:00:00Z',
      updatedAt: '2026-05-12T10:00:00Z',
      authorLogin: 'kurone-kito',
      lastEditedAt: null,
    },
    {
      id: 2,
      body: `<!-- forced-handoff: ${JSON.stringify(payload)} -->\n\n_maintainer: forced handoff — IDD automation marker. Do not edit._`,
      createdAt: '2026-05-12T10:01:00Z',
      updatedAt: '2026-05-12T10:01:00Z',
      authorLogin: 'maintainer',
      lastEditedAt: null,
    },
  ];
}

function forcedHandoffPrFixture(options: {
  scope: 'issue-only' | 'issue-plus-pr';
  claimIssueListed: boolean;
  linkedLookupFails: boolean;
}) {
  return createFakeProviderAdapter({
    ...baseFixture(),
    changeRequestConvergenceViews: {
      [PR_NUMBER]: {
        ...baseFixture().changeRequestConvergenceViews[PR_NUMBER],
        closingIssuesReferences: options.claimIssueListed
          ? [{ number: CLAIM_ISSUE }]
          : [],
      },
    },
    comments: { [CLAIM_ISSUE]: claimIssueComments(options.scope) },
    closingPullRequestPages: {
      [CLAIM_ISSUE]: [
        {
          nodes: [{ state: 'OPEN', number: 2, repository: 'o/r' }],
          hasNextPage: false,
          endCursor: null,
        },
      ],
    },
    closingPullRequestPageErrors: options.linkedLookupFails
      ? { [CLAIM_ISSUE]: 'simulated linked-PR lookup failure' }
      : undefined,
    changeRequestCommits: {
      [PR_NUMBER]: [
        { commit: { committer: { date: '2026-05-12T10:30:30Z' } } },
      ],
      2: [{ commit: { committer: { date: '2026-05-12T09:30:00Z' } } }],
    },
  } as never);
}

// The forcedBy authority read goes through gh, which the isolation guard
// blocks unless it is stubbed. Only the permission endpoint is answered.
const PERMISSION_GH_STUB = [
  "const joined = process.argv.join(' ');",
  'if (/\\/collaborators\\/[^ ]+\\/permission/.test(joined)) {',
  "  process.stdout.write(JSON.stringify({ permission: 'admin', role_name: 'admin' }) + '\\n');",
  '  process.exit(0);',
  '}',
  "process.stderr.write('unexpected gh call: ' + joined + '\\n');",
  'process.exit(1);',
].join('\n');

function collectPrFirstCommitAt(
  port: ReturnType<typeof createFakeProviderAdapter>,
  extraArgs: string[],
) {
  const restore = stubExecutable('gh', PERMISSION_GH_STUB);
  try {
    return withForcedHandoffPolicy(
      () =>
        collectFromGitHub(
          parseArgs([
            '--pr',
            String(PR_NUMBER),
            '--owner',
            'o',
            '--repo',
            'r',
            ...extraArgs,
          ]),
          () => port,
          { readChangedFiles: () => null },
        ).options.prFirstCommitAt,
    );
  } finally {
    restore();
  }
}

test('#3998: advisory convergence uses the earliest open claim-backing PR time for an auto-discovered claim issue', () => {
  const port = forcedHandoffPrFixture({
    scope: 'issue-only',
    claimIssueListed: true,
    linkedLookupFails: false,
  });
  assert.equal(collectPrFirstCommitAt(port, []), '2026-05-12T09:30:00Z');
});

test('#3998: advisory convergence uses the earliest open claim-backing PR time for an explicit claim issue', () => {
  const port = forcedHandoffPrFixture({
    scope: 'issue-only',
    claimIssueListed: false,
    linkedLookupFails: false,
  });
  assert.equal(
    collectPrFirstCommitAt(port, ['--claim-issue', String(CLAIM_ISSUE)]),
    '2026-05-12T09:30:00Z',
  );
});

test('#3998: advisory convergence fails the claim time closed when the linked-PR lookup fails', () => {
  const port = forcedHandoffPrFixture({
    scope: 'issue-only',
    claimIssueListed: true,
    linkedLookupFails: true,
  });
  assert.equal(collectPrFirstCommitAt(port, []), null);
});

test('#3998: advisory convergence does not read linked PRs for an issue-plus-PR handoff', () => {
  const port = forcedHandoffPrFixture({
    scope: 'issue-plus-pr',
    claimIssueListed: true,
    linkedLookupFails: true,
  });
  assert.equal(collectPrFirstCommitAt(port, []), '2026-05-12T10:30:30Z');
});

// --- #5507: the collector's low-risk read and its copilot gate ------------
// Each case stays on the fake provider, with `readChangedFiles` stubbed, so no
// `gh` process starts. The verdict itself is covered by
// tests/advisory-convergence.test.mts.

const COPILOT_BOT = 'copilot-pull-request-reviewer[bot]';

/**
 * A `complete` record names the head it was read at, which is the head of
 * `noReviewFixture` unless a test passes another one (kurone-kito/idd-skill#5589).
 */
function changedFilesRecord(
  paths: string[],
  state: 'complete' | 'files-unknown' = 'complete',
  headRefOid: string | null = state === 'complete' ? 'a'.repeat(40) : null,
  previousPaths: string[] = [],
): ChangedFilesRecord {
  return { number: PR_NUMBER, state, paths, previousPaths, headRefOid };
}

function noReviewFixture(extra: Record<string, unknown> = {}) {
  return createFakeProviderAdapter({
    ...baseFixture(),
    // The sandwich read in collectFromGitHub re-reads the head, so the fake
    // needs the same head the convergence view reports.
    changeRequestHeadShaAndAuthor: {
      [PR_NUMBER]: {
        headSha: 'a'.repeat(40),
        authorLogin: 'author-user',
        baseRefName: 'main',
      },
    },
    requestedReviewerLoginsGraphql: { [PR_NUMBER]: [] },
    ...extra,
  });
}

/** The REST pair's answer for the independent changed-file read (#5524). */
type IndependentLists = {
  paths: readonly string[];
  previousPaths: readonly string[];
} | null;

/**
 * Wraps a port so the REST pair that the independent changed-file read calls
 * answers from `readIndependent`. A `null` answer makes the call throw, as a
 * failed read does. Every other method is delegated to the port it wraps.
 * `independentReads` counts calls to the two REST-pair methods, so one
 * independent read counts 2.
 */
function withIndependentReads(
  port: ProviderPort,
  readIndependent: () => IndependentLists,
): { port: ProviderPort; independentReads: () => number } {
  let reads = 0;
  const counted = new Proxy(port, {
    get(target, name) {
      if (
        name === 'listChangeRequestChangedFiles' ||
        name === 'listChangeRequestRenamedFromPaths'
      ) {
        return () => {
          reads += 1;
          const lists = readIndependent();
          if (lists === null) {
            throw new Error('independent changed-file read failed');
          }
          return [
            ...(name === 'listChangeRequestChangedFiles'
              ? lists.paths
              : lists.previousPaths),
          ];
        };
      }
      return Reflect.get(target, name);
    },
  });
  return { port: counted, independentReads: () => reads };
}

/**
 * `readIndependent` defaults to `readChangedFiles`, so an agreeing second read
 * is the default. The result also reports `independentReads()`.
 */
function collectWithChangedFiles(
  port: ProviderPort,
  readChangedFiles: () => ChangedFilesRecord | null,
  readIndependent: () => IndependentLists = readChangedFiles,
) {
  const independent = withIndependentReads(port, readIndependent);
  return {
    ...collectFromGitHub(
      parseArgs(['--pr', String(PR_NUMBER), '--owner', 'o', '--repo', 'r']),
      () => independent.port,
      { readChangedFiles },
    ),
    independentReads: independent.independentReads,
  };
}

/** Counts the GraphQL requested-reviewers reads a port receives. */
function countGraphqlReads(port: ProviderPort): {
  port: ProviderPort;
  graphqlReads: () => number;
} {
  let reads = 0;
  const counted = new Proxy(port, {
    get(target, name) {
      const member = Reflect.get(target, name) as unknown;
      if (
        name === 'getChangeRequestRequestedReviewerLoginsGraphql' &&
        typeof member === 'function'
      ) {
        return (...args: unknown[]) => {
          reads += 1;
          return (member as (...callArgs: unknown[]) => unknown).apply(
            target,
            args,
          );
        };
      }
      return member;
    },
  });
  return { port: counted, graphqlReads: () => reads };
}

test('#5507: a docs-only pull request with no Copilot review gets a low-risk tier and converges', () => {
  withHermeticCwd(() => {
    const { inputs, options } = collectWithChangedFiles(noReviewFixture(), () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.deepEqual(inputs.lowRiskTier, {
      tier: 'low-risk',
      reason: 'every changed file is under docs/ or tests/',
      safetyPathHits: [],
      copilotPending: false,
    });
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.pending, false);
    assert.equal(verdict.ready, true);
    assert.deepEqual(verdict.reasons, []);
    assert.deepEqual(verdict.nextActions, []);
  });
});

test('#5507: a pull request that changes src/ keeps the not-reviewed reason and names the path in its tier', () => {
  withHermeticCwd(() => {
    const { inputs, options } = collectWithChangedFiles(noReviewFixture(), () =>
      changedFilesRecord(['src/scripts/x.mts']),
    );
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.ready, false);
    assert.deepEqual(verdict.reasons, [
      'copilot has not reviewed this pull request yet',
    ]);
    assert.equal(verdict.lowRiskTier?.tier, 'review-required');
    assert.equal(
      verdict.lowRiskTier?.reason,
      'src/scripts/x.mts is a safety path',
    );
  });
});

test('#5507: a pull request whose changed-file list is unknown, or whose read throws, is review-required', () => {
  withHermeticCwd(() => {
    const unknown = collectWithChangedFiles(noReviewFixture(), () =>
      changedFilesRecord([], 'files-unknown'),
    );
    assert.equal(unknown.inputs.lowRiskTier?.tier, 'review-required');
    const thrown = collectWithChangedFiles(noReviewFixture(), () => {
      throw new Error('changed-file read failed');
    });
    assert.equal(thrown.inputs.lowRiskTier?.tier, 'review-required');
    for (const { inputs, options } of [unknown, thrown]) {
      const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
      assert.equal(verdict.ready, false);
      assert.equal(verdict.pending, true);
    }
  });
});

test('#5507: a pending Copilot request keeps a low-risk pull request not ready', () => {
  withHermeticCwd(() => {
    const { inputs, options } = collectWithChangedFiles(
      noReviewFixture({
        requestedReviewerLogins: { [PR_NUMBER]: [COPILOT_BOT] },
      }),
      () => changedFilesRecord(['docs/guide.md']),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'low-risk');
    assert.equal(inputs.lowRiskTier?.copilotPending, true);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.pending, true);
    assert.equal(verdict.ready, false);
  });
});

test('#5507: a thrown GraphQL copilot read makes the copilot state unknown, so the pull request is not ready', () => {
  withHermeticCwd(() => {
    const base = noReviewFixture();
    const failing = new Proxy(base, {
      get(target, name) {
        if (name === 'getChangeRequestRequestedReviewerLoginsGraphql') {
          return () => {
            throw new Error('graphql unavailable');
          };
        }
        return Reflect.get(target, name);
      },
    });
    const { inputs, options } = collectWithChangedFiles(failing, () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'low-risk');
    assert.equal(inputs.lowRiskTier?.copilotPending, true);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.ready, false);
  });
});

test('#5507: an older Copilot review reads no tier and keeps the verdict it had before', () => {
  withHermeticCwd(() => {
    const port = noReviewFixture({
      reviewsWithHeadCommitDate: {
        [PR_NUMBER]: {
          reviews: [
            {
              id: 'PRR_old',
              authorLogin: COPILOT_BOT,
              authorTypename: 'Bot',
              submittedAt: '2026-07-31T10:00:00Z',
              commitId: 'b'.repeat(40),
              commentCount: 0,
              body: '',
              state: 'COMMENTED',
            },
          ],
          headCommittedAt: '2026-07-31T23:00:00Z',
        },
      },
    });
    const { inputs, options } = collectWithChangedFiles(port, () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.equal('lowRiskTier' in inputs, false);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.review.found, true);
    assert.equal(verdict.ready, false);
    assert.equal('lowRiskTier' in verdict, false);
  });
});

test('#5507: a thrown REST reviewer read makes the copilot state unknown, so the pull request is not ready', () => {
  withHermeticCwd(() => {
    const base = noReviewFixture();
    const failing = new Proxy(base, {
      get(target, name) {
        if (name === 'getChangeRequestRequestedReviewerLogins') {
          return () => {
            throw new Error('REST reviewer unavailable');
          };
        }
        return Reflect.get(target, name);
      },
    });
    const { inputs, options } = collectWithChangedFiles(failing, () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'low-risk');
    assert.equal(inputs.lowRiskTier?.copilotPending, true);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.pending, true);
    assert.equal(verdict.ready, false);
  });
});

test('#5507: a thrown timeline read makes the copilot state unknown, so the pull request is not ready', () => {
  withHermeticCwd(() => {
    const base = noReviewFixture();
    const failing = new Proxy(base, {
      get(target, name) {
        if (name === 'getWorkItemTimeline') {
          return () => {
            throw new Error('timeline unavailable');
          };
        }
        return Reflect.get(target, name);
      },
    });
    const { inputs, options } = collectWithChangedFiles(failing, () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'low-risk');
    assert.equal(inputs.lowRiskTier?.copilotPending, true);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.pending, true);
    assert.equal(verdict.ready, false);
  });
});

test('#5507: a head that moved after the verdict head was read makes the file list unknown, so the pull request is not ready', () => {
  withHermeticCwd(() => {
    const base = noReviewFixture();
    const moved = new Proxy(base, {
      get(target, name) {
        if (name === 'getChangeRequestHeadShaAndAuthor') {
          return () => ({
            headSha: 'b'.repeat(40),
            authorLogin: 'author-user',
            baseRefName: 'main',
          });
        }
        return Reflect.get(target, name);
      },
    });
    const { inputs, options } = collectWithChangedFiles(moved, () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'review-required');
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.ready, false);
  });
});

test('#5507: a Copilot review that lands during collection reads no tier', () => {
  withHermeticCwd(() => {
    const base = noReviewFixture();
    let reads = 0;
    const landing = new Proxy(base, {
      get(target, name) {
        if (name === 'getChangeRequestReviewsWithHeadCommitDate') {
          return (number: number) => {
            reads += 1;
            const first = Reflect.apply(Reflect.get(target, name), target, [
              number,
            ]);
            if (reads === 1) return first;
            return {
              ...first,
              reviews: [
                {
                  id: 'PRR_late',
                  authorLogin: COPILOT_BOT,
                  authorTypename: 'Bot',
                  submittedAt: '2026-07-31T10:00:00Z',
                  commitId: 'b'.repeat(40),
                  commentCount: 0,
                  body: '',
                  state: 'COMMENTED',
                },
              ],
            };
          };
        }
        return Reflect.get(target, name);
      },
    });
    const { inputs, options } = collectWithChangedFiles(landing, () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.equal('lowRiskTier' in inputs, false);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.ready, false);
  });
});

test('#5507: a reply-only Copilot review on an older commit reads no tier', () => {
  withHermeticCwd(() => {
    const port = noReviewFixture({
      reviewsWithHeadCommitDate: {
        [PR_NUMBER]: {
          reviews: [
            {
              id: 'PRR_reply',
              authorLogin: COPILOT_BOT,
              authorTypename: 'Bot',
              submittedAt: '2026-07-31T10:00:00Z',
              commitId: 'b'.repeat(40),
              commentCount: 0,
              body: '',
              state: 'COMMENTED',
              replyOnly: true,
            },
          ],
          headCommittedAt: '2026-07-31T23:00:00Z',
        },
      },
    });
    const { inputs, options } = collectWithChangedFiles(port, () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.equal('lowRiskTier' in inputs, false);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.ready, false);
    assert.equal(verdict.pending, true);
  });
});

test('#5507: a non-default primary bot reads no tier and never waives', () => {
  withHermeticCwd(() => {
    mkdirSync(join(process.cwd(), '.github', 'idd'), { recursive: true });
    writeFileSync(
      join(process.cwd(), '.github', 'idd', 'config.json'),
      JSON.stringify({ advisoryWait: { primaryBotLogin: 'octocat' } }),
    );
    const { inputs, options } = collectWithChangedFiles(noReviewFixture(), () =>
      changedFilesRecord(['docs/guide.md']),
    );
    assert.equal(options.primaryBotLogin, 'octocat');
    assert.equal('lowRiskTier' in inputs, false);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.pending, true);
    assert.equal(verdict.ready, false);
  });
});

const GATE_CASES = [
  {
    name: 'the REST requested reviewers already list the bot',
    fixture: { requestedReviewerLogins: { [PR_NUMBER]: [COPILOT_BOT] } },
    graphqlReads: 0,
  },
  {
    name: 'the timeline shows a Copilot request after the head commit',
    fixture: {
      timelines: {
        [PR_NUMBER]: [
          { event: 'committed', sha: HEAD_SHA },
          {
            event: 'review_requested',
            requested_reviewer: { login: COPILOT_BOT },
          },
        ],
      },
    },
    graphqlReads: 0,
  },
  {
    name: 'neither signal is present',
    fixture: {},
    graphqlReads: 1,
  },
];

for (const gateCase of GATE_CASES) {
  test(`#5507: the collector's GraphQL gate reads exactly when readAdvisoryWaitState's does, when ${gateCase.name}`, () => {
    withHermeticCwd(() => {
      // readAdvisoryWaitState also reads the head SHA, which the collector
      // gets from the convergence view, so the fixture names it explicitly.
      const gateFixture = {
        ...baseFixture(),
        changeRequestHeadShas: { [PR_NUMBER]: HEAD_SHA },
        ...gateCase.fixture,
      };
      const collected = countGraphqlReads(
        createFakeProviderAdapter(gateFixture),
      );
      collectWithChangedFiles(collected.port, () =>
        changedFilesRecord(['docs/guide.md']),
      );
      // Only readAdvisoryWaitState reads the base ref its policy is loaded at
      // (issue #5753). The collector's fixture stays as it was, because a
      // `changeRequestHeadShaAndAuthor` entry would also let its second head
      // read succeed and change the GraphQL count this test compares.
      const waitState = countGraphqlReads(
        createFakeProviderAdapter({
          ...gateFixture,
          changeRequestHeadShaAndAuthor: {
            [PR_NUMBER]: {
              headSha: HEAD_SHA,
              authorLogin: 'author-user',
              baseRefName: 'main',
            },
          },
        }),
      );
      readAdvisoryWaitState(waitState.port, {
        prNumber: PR_NUMBER,
        owner: 'o',
        repo: 'r',
        trustedMarkerLogins: '',
        claimId: '',
        agentId: '',
        now: '',
        clock: () => Date.parse('2026-08-01T00:00:00Z'),
        loadTrustedConfig: () => null,
      });
      assert.equal(collected.graphqlReads(), gateCase.graphqlReads);
      assert.equal(waitState.graphqlReads(), gateCase.graphqlReads);
    });
  });
}

test('#5524: a docs-only pull request makes the second read, two REST-pair calls, and still converges', () => {
  withHermeticCwd(() => {
    const { inputs, options, independentReads } = collectWithChangedFiles(
      noReviewFixture(),
      () => changedFilesRecord(['docs/guide.md']),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'low-risk');
    assert.equal(independentReads(), 2);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.ready, true);
  });
});

test('#5524: a second changed-file read that differs from the first makes the tier review-required', () => {
  withHermeticCwd(() => {
    const { inputs, options } = collectWithChangedFiles(
      noReviewFixture(),
      () => changedFilesRecord(['docs/guide.md']),
      () => ({ paths: ['docs/other.md'], previousPaths: [] }),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'review-required');
    assert.equal(
      inputs.lowRiskTier?.reason,
      'the two changed-file reads differ at docs/guide.md',
    );
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.ready, false);
  });
});

test('#5524: a second read that is null or throws makes the tier review-required', () => {
  withHermeticCwd(() => {
    const nullRead = collectWithChangedFiles(
      noReviewFixture(),
      () => changedFilesRecord(['docs/guide.md']),
      () => null,
    );
    const thrownRead = collectWithChangedFiles(
      noReviewFixture(),
      () => changedFilesRecord(['docs/guide.md']),
      () => {
        throw new Error('independent read failed');
      },
    );
    for (const { inputs, options } of [nullRead, thrownRead]) {
      assert.equal(inputs.lowRiskTier?.tier, 'review-required');
      assert.equal(
        inputs.lowRiskTier?.reason,
        'the independent changed-file read failed',
      );
      const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
      assert.equal(verdict.ready, false);
      assert.equal(verdict.pending, true);
    }
  });
});

test('#5524: a Copilot request that appears during the reads keeps the tier and marks the copilot state pending', () => {
  withHermeticCwd(() => {
    const base = noReviewFixture();
    let requestReads = 0;
    const requesting = new Proxy(base, {
      get(target, name) {
        if (name === 'getChangeRequestRequestedReviewerLogins') {
          return (_number: number) => {
            requestReads += 1;
            if (requestReads < 2) return [];
            return [COPILOT_BOT];
          };
        }
        return Reflect.get(target, name);
      },
    });
    const { inputs, options } = collectWithChangedFiles(
      requesting,
      () => changedFilesRecord(['docs/guide.md']),
      () => ({ paths: ['docs/guide.md'], previousPaths: [] }),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'low-risk');
    assert.equal(inputs.lowRiskTier?.copilotPending, true);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.pending, true);
    assert.equal(verdict.ready, false);
  });
});

test('#5524: a Copilot review that lands during the independent read reads no tier', () => {
  withHermeticCwd(() => {
    const base = noReviewFixture();
    let reviewReads = 0;
    const landing = new Proxy(base, {
      get(target, name) {
        if (name === 'getChangeRequestReviewsWithHeadCommitDate') {
          return (number: number) => {
            reviewReads += 1;
            const first = Reflect.apply(Reflect.get(target, name), target, [
              number,
            ]);
            if (reviewReads < 3) return first;
            return {
              ...first,
              reviews: [
                {
                  id: 'PRR_during_read',
                  authorLogin: COPILOT_BOT,
                  authorTypename: 'Bot',
                  submittedAt: '2026-07-31T10:00:00Z',
                  commitId: 'b'.repeat(40),
                  commentCount: 0,
                  body: '',
                  state: 'COMMENTED',
                },
              ],
            };
          };
        }
        return Reflect.get(target, name);
      },
    });
    const { inputs, options } = collectWithChangedFiles(
      landing,
      () => changedFilesRecord(['docs/guide.md']),
      () => ({ paths: ['docs/guide.md'], previousPaths: [] }),
    );
    assert.equal('lowRiskTier' in inputs, false);
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.ready, false);
  });
});

test('#5524: a second read that lists a safety path keeps the check pending and asks for a review', () => {
  withHermeticCwd(() => {
    const { inputs, options } = collectWithChangedFiles(
      noReviewFixture(),
      () => changedFilesRecord(['docs/guide.md']),
      () => ({
        paths: ['docs/guide.md', 'src/scripts/x.mts'],
        previousPaths: [],
      }),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'review-required');
    assert.equal(
      inputs.lowRiskTier?.reason,
      'src/scripts/x.mts is a safety path in the independent read',
    );
    const verdict = computeAdvisoryConvergenceVerdict(inputs, options);
    assert.equal(verdict.pending, true);
    assert.ok(
      verdict.nextActions.some(
        (action) =>
          action.token ===
          ADVISORY_CONVERGENCE_NEXT_ACTION_TOKEN.REQUEST_REVIEW,
      ),
    );
  });
});

test('#5589: files read at another head give no tier, though both file reads agree and every head check returns the captured head (A to B to A)', () => {
  withHermeticCwd(() => {
    // The captured head is `a`*40 (A) and every head check returns A. The
    // first read describes B's docs-only list and the REST pair agrees with it.
    const { inputs, independentReads } = collectWithChangedFiles(
      noReviewFixture(),
      () => changedFilesRecord(['docs/guide.md'], 'complete', 'b'.repeat(40)),
      () => ({ paths: ['docs/guide.md'], previousPaths: [] }),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'review-required');
    assert.equal(
      inputs.lowRiskTier?.reason,
      'the changed-file list is unknown',
    );
    // The record is dropped before the second read, so no REST pair call runs.
    assert.equal(independentReads(), 0);
  });
});

for (const [name, record] of [
  ['no head', changedFilesRecord(['docs/guide.md'], 'complete', null)],
  [
    'a head that is not a commit name',
    changedFilesRecord(['docs/guide.md'], 'complete', 'not-a-commit'),
  ],
  [
    'a renamed file at the captured head',
    changedFilesRecord(['docs/new.md'], 'complete', 'a'.repeat(40), [
      'docs/old.md',
    ]),
  ],
] as const) {
  test(`#5589: a record with ${name} gives no tier`, () => {
    withHermeticCwd(() => {
      const { inputs } = collectWithChangedFiles(
        noReviewFixture(),
        () => record,
      );
      assert.equal(inputs.lowRiskTier?.tier, 'review-required');
    });
  });
}

test('#5589: a record read at the captured head in another letter case still gives the low-risk tier', () => {
  withHermeticCwd(() => {
    const { inputs } = collectWithChangedFiles(noReviewFixture(), () =>
      changedFilesRecord(['docs/guide.md'], 'complete', 'A'.repeat(40)),
    );
    assert.equal(inputs.lowRiskTier?.tier, 'low-risk');
  });
});

test('#5524: a head change between the first and the second read makes the tier review-required, though the lists agree', () => {
  withHermeticCwd(() => {
    let independentRan = false;
    const base = noReviewFixture();
    const moving = new Proxy(base, {
      get(target, name) {
        if (name === 'getChangeRequestHeadShaAndAuthor') {
          return () => ({
            headSha: independentRan ? 'b'.repeat(40) : 'a'.repeat(40),
            authorLogin: 'author-user',
            baseRefName: 'main',
          });
        }
        return Reflect.get(target, name);
      },
    });
    const { inputs } = collectWithChangedFiles(
      moving,
      () => changedFilesRecord(['docs/guide.md']),
      () => {
        independentRan = true;
        return { paths: ['docs/guide.md'], previousPaths: [] };
      },
    );
    assert.equal(inputs.lowRiskTier?.tier, 'review-required');
    assert.equal(
      inputs.lowRiskTier?.reason,
      'the changed-file list is unknown',
    );
  });
});

test('#5524: the second read is skipped when the first read leaves no low-risk verdict or a Copilot review gates the tier', () => {
  const olderReview = noReviewFixture({
    reviewsWithHeadCommitDate: {
      [PR_NUMBER]: {
        reviews: [
          {
            id: 'PRR_old',
            authorLogin: COPILOT_BOT,
            authorTypename: 'Bot',
            submittedAt: '2026-07-31T10:00:00Z',
            commitId: 'b'.repeat(40),
            commentCount: 0,
            body: '',
            state: 'COMMENTED',
          },
        ],
        headCommittedAt: '2026-07-31T23:00:00Z',
      },
    },
  });
  const replyOnly = noReviewFixture({
    reviewsWithHeadCommitDate: {
      [PR_NUMBER]: {
        reviews: [
          {
            id: 'PRR_reply',
            authorLogin: COPILOT_BOT,
            authorTypename: 'Bot',
            submittedAt: '2026-07-31T10:00:00Z',
            commitId: 'b'.repeat(40),
            commentCount: 0,
            body: '',
            state: 'COMMENTED',
            replyOnly: true,
          },
        ],
        headCommittedAt: '2026-07-31T23:00:00Z',
      },
    },
  });
  const setups = [
    withHermeticCwd(() =>
      collectWithChangedFiles(noReviewFixture(), () => null),
    ),
    withHermeticCwd(() =>
      collectWithChangedFiles(noReviewFixture(), () =>
        changedFilesRecord([], 'files-unknown'),
      ),
    ),
    withHermeticCwd(() =>
      collectWithChangedFiles(olderReview, () =>
        changedFilesRecord(['docs/guide.md']),
      ),
    ),
    withHermeticCwd(() =>
      collectWithChangedFiles(replyOnly, () =>
        changedFilesRecord(['docs/guide.md']),
      ),
    ),
    withHermeticCwd(() => {
      mkdirSync(join(process.cwd(), '.github', 'idd'), { recursive: true });
      writeFileSync(
        join(process.cwd(), '.github', 'idd', 'config.json'),
        JSON.stringify({ advisoryWait: { primaryBotLogin: 'octocat' } }),
      );
      return collectWithChangedFiles(noReviewFixture(), () =>
        changedFilesRecord(['docs/guide.md']),
      );
    }),
  ];
  assert.deepEqual(
    setups.map((setup) => setup.independentReads()),
    [0, 0, 0, 0, 0],
  );
});
