import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

import { auditAuthoredIssue } from '../src/scripts/audit-authored-issue.mts';
import {
  DEFAULT_AUTOPILOT_SUITABILITY_FLOOR,
  parseAutopilotSuitability,
} from '../src/scripts/autopilot-suitability.mts';
import {
  buildMergedPrFeedbackSweep,
  buildOpenReadySection,
  buildWeeklyBodyOptions,
  createOpenPrReadiness,
  type MergedPrInput,
  type MergedPrSweepResult,
  OPEN_READY_SECTION_EMPTY_LINE,
  OPEN_READY_SECTION_HEADING,
  openPrReadinessArgvCandidates,
  openPrReadinessIdentityArgv,
  parseArgs,
  renderMergedPrSweepOutput,
  renderOpenReadySection,
  renderWeeklySweepIssueBody,
  runMergedPrFeedbackSweep,
  type SweepReviewInput,
  WEEKLY_SWEEP_ISSUE_TITLE,
} from '../src/scripts/merged-pr-feedback-sweep.mts';
import { POLICY_DEFAULTS } from '../src/scripts/policy-helpers.mts';
import { parseArgs as parseReadinessArgs } from '../src/scripts/pre-merge-readiness.mts';
import { CODERABBIT_SUMMARY_MARKER } from '../src/scripts/protocol-helpers.mts';
import {
  createFakeProviderAdapter,
  type FakeProviderFixture,
} from '../src/scripts/provider-adapter-fake.mts';
import type { ProviderPort } from '../src/scripts/provider-port.mts';
import { parseWorkflowYamlSubset } from '../src/scripts/workflow-yaml-subset.mts';
import {
  readSharedSetupNodePin,
  SETUP_NODE_USE_LINE,
  setupNodeUseLine,
} from './setup-node-pin.mts';
import { buildCommentThread } from './test-utils.mts';

const OPTIONS = {
  trustedMarkerActors: ['kurone-kito'],
  advisoryBotLogins: ['coderabbitai[bot]'],
  iddAgentLogins: ['kurone-kito'],
};

const RATE_LIMIT_NOTICE = `${CODERABBIT_SUMMARY_MARKER}\n\n> ## Review limit reached`;
const RATE_LIMIT_DISPOSITION =
  '**Rejected** — coderabbitai[bot] did not review HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa (review limit reached / rate limited); this is not a completed review (source: #issuecomment-100)\n\n<!-- idd-skill-review-reply -->';

// #4181: an excerpt of the live body of CodeRabbit comment 6139874139 on
// kurone-kito/idd-skill (fetched 2026-10-13). CodeRabbit edits this summary in
// place, so its lastEditedAt is set after the trusted rejection that names it.
const LIVE_RATE_LIMIT_SUMMARY = `<!-- This is an auto-generated comment: summarize by coderabbit.ai -->
<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->

> [!WARNING]
> ## Review limit reached
>
> Your organization has reached its usage spending cap. Adjust your spending cap in the [billing tab](https://app.coderabbit.ai/settings/billing?tab=usage&orgId=ORG_ID).
>
> **Next included review available in 21 minutes.**
>
> [Check out review usage here](https://app.coderabbit.ai/dashboard/review-capacity?orgId=ORG_ID).
>
> [Learn how review limits work](https://docs.coderabbit.ai/management/plans#rate-limits).

<!-- end of auto-generated comment: rate limited by coderabbit.ai -->`;
const LIVE_RATE_LIMIT_REJECTION =
  '**Rejected** — coderabbitai[bot] did not review HEAD e977d0d6e1de2a03df5f92d00f69b1afff445d7c (review limit reached / rate limited); this is not a completed review (source: #issuecomment-6139874139)\n\n<!-- idd-skill-review-reply -->';

// --- #1450: migration onto the shared cli-args.mts wrapper -----------------

test('parseArgs: parses --pr (repeatable), --days, and --limit', () => {
  const args = parseArgs(['--pr', '5', '--pr', '9', '--days', '7']);
  assert.deepEqual(args.prNumbers, [5, 9]);
  assert.equal(args.days, 7);
  assert.equal(args.limit, 100);
  assert.equal(args.since, null);
  assert.equal(args.help, false);
});

test('parseArgs: --prs is comma-split and preserves its own error shape', () => {
  const args = parseArgs(['--prs', '5,9']);
  assert.deepEqual(args.prNumbers, [5, 9]);
  assert.throws(
    () => parseArgs(['--prs', '5,bad']),
    /--prs expects comma-separated positive integers, got "bad"/,
  );
});

test('parseArgs: repeated --prs occurrences all accumulate (not just the last)', () => {
  // Regression coverage for a Codex review finding on #1450: a
  // non-multiple parseArgs string flag keeps only the LAST occurrence
  // when repeated, which would silently drop 1 and 2 here.
  const args = parseArgs(['--prs', '1,2', '--prs', '3,4']);
  assert.deepEqual(args.prNumbers, [1, 2, 3, 4]);
});

test('parseArgs: interleaved --prs/--pr occurrences preserve argv order', () => {
  // Regression coverage for a second #1450 review finding: grouping every
  // --pr occurrence before every --prs occurrence silently reordered
  // interleaved input (plural-before-singular is the case that would have
  // been missed by only ever putting --pr first, as the test above does).
  const args = parseArgs(['--prs', '1,2', '--pr', '3']);
  assert.deepEqual(args.prNumbers, [1, 2, 3]);
});

test('parseArgs: the --pr=<value> equals-form is recognized in order', () => {
  const args = parseArgs(['--prs', '1,2', '--pr=3']);
  assert.deepEqual(args.prNumbers, [1, 2, 3]);
});

test('parseArgs: a missing --days value throws', () => {
  assert.throws(() => parseArgs(['--days']));
});

test('parseArgs: a flag-shaped value throws instead of being swallowed', () => {
  // Previously --since would greedily accept '--days' as its literal
  // value, silently leaving --days unset (the #1082 gap this migration
  // closes structurally for this helper).
  assert.throws(() => parseArgs(['--since', '--days', '3']));
});

test('parseArgs: rejects an unknown flag', () => {
  assert.throws(() => parseArgs(['--bogus']));
});

test('parseArgs: --help is recognized', () => {
  const args = parseArgs(['--help']);
  assert.equal(args.help, true);
});

test('surfaces an unresolved reviewer thread with no disposition', () => {
  const prs: MergedPrInput[] = [
    {
      number: 1,
      mergedAt: '2026-06-10T00:00:00Z',
      mergeCommit: 'abc',
      threads: [
        buildCommentThread(false, [
          {
            login: 'coderabbitai[bot]',
            body: 'This loop can deadlock.',
            createdAt: '2026-06-09T00:00:00Z',
          },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unresolvedThreads.length, 1);
  assert.equal(result.prs[0].unresolvedThreads[0].author, 'coderabbitai[bot]');
  assert.equal(result.prs[0].unresolvedThreads[0].path, 'src/x.mts');
  assert.equal(result.prs[0].unresolvedThreads[0].dispositioned, false);
  assert.equal(result.prs[0].unresolvedThreads[0].advisoryBot, true);
  assert.equal(result.summary.unresolvedThreadCount, 1);
});

// #2473: Copilot's inline review-comment replies report a bare, capitalized
// display-name login (`Copilot`) rather than the `[bot]`-suffixed slug login
// (`copilot-pull-request-reviewer[bot]`) its top-level review carries.
// `isKnownReviewBot` previously recognized only the slug form, so a thread
// whose sole comment came from this bare form was misclassified as a
// non-advisory-bot (human) thread.
test('recognizes a review-comment reply carrying the bare "Copilot" display-name login as an advisory bot', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3,
      threads: [
        buildCommentThread(false, [
          {
            login: 'Copilot',
            body: 'This branch is unreachable.',
            createdAt: '2026-06-09T00:00:00Z',
          },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unresolvedThreads.length, 1);
  assert.equal(result.prs[0].unresolvedThreads[0].author, 'copilot');
  assert.equal(result.prs[0].unresolvedThreads[0].advisoryBot, true);
});

test('excludes a resolved thread', () => {
  const prs: MergedPrInput[] = [
    {
      number: 2,
      threads: [
        buildCommentThread(true, [
          {
            login: 'coderabbitai[bot]',
            body: 'nit',
            createdAt: '2026-06-09T00:00:00Z',
          },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('marks an unresolved thread dispositioned when the agent replied with a marker', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3,
      threads: [
        buildCommentThread(false, [
          {
            login: 'coderabbitai[bot]',
            body: 'concern',
            createdAt: '2026-06-09T00:00:00Z',
          },
          {
            login: 'kurone-kito',
            body: '**Rejected** — false positive.',
            createdAt: '2026-06-09T01:00:00Z',
          },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs[0].unresolvedThreads[0].dispositioned, true);
});

test('marks an unresolved thread dispositioned on an IDD AMD reply', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3,
      threads: [
        buildCommentThread(false, [
          {
            login: 'coderabbitai[bot]',
            body: 'concern',
            createdAt: '2026-06-09T00:00:00Z',
          },
          {
            login: 'kurone-kito',
            body: '**Awaiting maintainer decision** — needs a call.',
            createdAt: '2026-06-09T01:00:00Z',
          },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs[0].unresolvedThreads[0].dispositioned, true);
});

test('does not mark an unresolved thread dispositioned on an edited IDD AMD reply', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3,
      threads: [
        buildCommentThread(false, [
          {
            login: 'coderabbitai[bot]',
            body: 'concern',
            createdAt: '2026-06-09T00:00:00Z',
          },
          {
            login: 'kurone-kito',
            body: '**Awaiting maintainer decision** — needs a call.',
            createdAt: '2026-06-09T01:00:00Z',
            lastEditedAt: '2026-06-09T02:00:00Z',
          },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs[0].unresolvedThreads[0].dispositioned, false);
});

test('excludes a thread the IDD agent itself opened', () => {
  const prs: MergedPrInput[] = [
    {
      number: 4,
      threads: [
        buildCommentThread(false, [
          {
            login: 'kurone-kito',
            body: 'self note',
            createdAt: '2026-06-09T00:00:00Z',
          },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('surfaces a non-IDD regular comment with no later disposition', () => {
  const prs: MergedPrInput[] = [
    {
      number: 5,
      comments: [
        {
          body: 'Did you consider X?',
          url: 'https://example/c',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(result.prs[0].unaddressedComments[0].kind, 'comment');
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'coderabbitai[bot]',
  );
});

test('excludes a comment addressed by a later IDD disposition', () => {
  const prs: MergedPrInput[] = [
    {
      number: 6,
      comments: [
        {
          body: 'Did you consider X?',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          body: '**Rejected** — covered.',
          createdAt: '2026-06-09T02:00:00Z',
          lastEditedAt: null,
          author: { login: 'kurone-kito' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('a later thread-level IDD disposition addresses a top-level comment', () => {
  const prs: MergedPrInput[] = [
    {
      number: 15,
      comments: [
        {
          body: 'Did you consider X?',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
      // The disposition lives inside a (resolved) review thread, not as a
      // top-level comment; it must still count as the "later disposition".
      threads: [
        buildCommentThread(true, [
          {
            login: 'coderabbitai[bot]',
            body: 'related concern',
            createdAt: '2026-06-09T00:30:00Z',
          },
          {
            login: 'kurone-kito',
            body: '**Accepted** — covered in follow-up.',
            createdAt: '2026-06-09T02:00:00Z',
          },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('prefers updatedAt when ordering an unedited IDD disposition', () => {
  const prs: MergedPrInput[] = [
    {
      number: 17,
      comments: [
        {
          body: 'concern',
          createdAt: '2026-06-09T01:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          // Created BEFORE the concern but edited AFTER it: the disposition
          // must still count as the later disposition (updatedAt wins).
          body: '**Rejected** — not applicable.',
          createdAt: '2026-06-09T00:00:00Z',
          updatedAt: '2026-06-09T02:00:00Z',
          lastEditedAt: null,
          author: { login: 'kurone-kito' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('does not let an edited IDD disposition address merged feedback', () => {
  const prs: MergedPrInput[] = [
    {
      number: 18,
      comments: [
        {
          body: 'concern',
          createdAt: '2026-06-09T01:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          body: '**Rejected** — not applicable.',
          createdAt: '2026-06-09T00:00:00Z',
          updatedAt: '2026-06-09T02:00:00Z',
          lastEditedAt: '2026-06-09T02:00:00Z',
          author: { login: 'kurone-kito' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
});

test('surfaces a non-IDD comment that opens with a disposition marker', () => {
  const prs: MergedPrInput[] = [
    {
      number: 14,
      comments: [
        {
          body: '**Rejected** — I disagree with this approach; it breaks X.',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'a-human' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(result.prs[0].unaddressedComments[0].author, 'a-human');
});

test('a non-disposition IDD comment (e.g. a marker) does not address feedback', () => {
  const prs: MergedPrInput[] = [
    {
      number: 7,
      comments: [
        {
          body: 'Did you consider X?',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
        // a later IDD comment that is NOT a disposition (operational marker)
        {
          body: '<!-- review-watermark: kurone-kito cid head 2026 1 none -->\n\n_note_',
          createdAt: '2026-06-09T03:00:00Z',
          author: { login: 'kurone-kito' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'coderabbitai[bot]',
  );
});

test('excludes a trusted IDD operational marker comment from the feedback set', () => {
  const prs: MergedPrInput[] = [
    {
      number: 8,
      comments: [
        {
          body: '<!-- claimed-by: kurone-kito cid supersedes: none 2026 branch: issue/1 -->\n\n_claim_',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'kurone-kito' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('excludes an IDD bookkeeping marker even from CI automation', () => {
  const prs: MergedPrInput[] = [
    {
      number: 13,
      comments: [
        {
          body: '<!-- idd-cleanup-evidence: applied applied:1 failed:0 -->\n\n_evidence_',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'github-actions[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

// kurone-kito/idd-skill#3267: isIddBookkeeping routed through the shared
// classifyIddPrComment, in place of the former unconditional
// `body.startsWith('<!-- idd-')` short-circuit.

test('excludes a trusted historical live-status digest', () => {
  const prs: MergedPrInput[] = [
    {
      number: 14,
      comments: [
        {
          body: '<!-- idd-live-status: historical -->\n\n| Field | Value |\n| --- | --- |\n| Phase | E1 |\n',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'kurone-kito' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('surfaces a GitHub Actions claimed-by comment when either login is an IDD agent', () => {
  for (const login of ['github-actions[bot]', 'github-actions']) {
    const prs: MergedPrInput[] = [
      {
        number: 16,
        comments: [
          {
            body: `<!-- claimed-by: ${login} claim-abc supersedes: none 2026-06-09T00:00:00Z branch: issue/1-test -->\n\n_note_`,
            createdAt: '2026-06-09T00:00:00Z',
            author: { login },
          },
        ],
      },
    ];
    const result = buildMergedPrFeedbackSweep(prs, {
      ...OPTIONS,
      trustedMarkerActors: ['kurone-kito', login],
      iddAgentLogins: ['kurone-kito', login],
    });
    assert.equal(result.prs.length, 1);
    assert.equal(result.prs[0].unaddressedComments.length, 1);
    assert.equal(result.prs[0].unaddressedComments[0].author, login);
  }
});

test('still excludes github-actions cleanup evidence when that login is an IDD agent', () => {
  const prs: MergedPrInput[] = [
    {
      number: 17,
      comments: [
        {
          body: '<!-- idd-cleanup-evidence: applied applied:1 failed:0 -->\n\n_evidence_',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'github-actions[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, {
    ...OPTIONS,
    iddAgentLogins: ['kurone-kito', 'github-actions[bot]'],
  });
  assert.equal(result.prs.length, 0);
});

test('excludes GraphQL github-actions waiver and cleanup evidence from the merged-PR sweep', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3566,
      comments: [
        {
          body: '<!-- idd-external-check-waiver: idd-advisory-convergence head:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa reason:self-referential-bootstrap-auto expires:2099-01-01T00:00:00Z run-id:123456789 claim:none -->',
          createdAt: '2026-09-27T00:00:00Z',
          author: { login: 'github-actions' },
        },
        {
          body: '<!-- idd-cleanup-evidence: complete applied:1 failed:0 skipped:0 viewer-cannot-minimize:0 retry-attempts:0 retry-bound-exhausted:false -->',
          createdAt: '2026-09-27T00:01:00Z',
          author: { login: 'github-actions' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.deepEqual(result.prs, []);
});

test('surfaces an untrusted <!-- idd- comment instead of unconditionally dropping it', () => {
  const prs: MergedPrInput[] = [
    {
      number: 15,
      comments: [
        {
          body: '<!-- idd-live-status: historical -->\n\n| Field | Value |\n| --- | --- |\n| Phase | E1 |\n',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'a-random-outsider' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'a-random-outsider',
  );
});

// --- #1488: reuse isReviewSummaryComment so the sweep and E6 agree --------

test('excludes a CodeRabbit summary-walkthrough comment from unaddressedComments', () => {
  const prs: MergedPrInput[] = [
    {
      number: 18,
      comments: [
        {
          body: `${CODERABBIT_SUMMARY_MARKER}\n\n## Walkthrough\n\nRefactors X.`,
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('the summary exclusion is comment-scoped: a genuine comment and an unresolved thread in the same PR are still surfaced', () => {
  const prs: MergedPrInput[] = [
    {
      number: 19,
      threads: [
        buildCommentThread(false, [
          {
            login: 'coderabbitai[bot]',
            body: 'This loop can deadlock.',
            createdAt: '2026-06-09T00:00:00Z',
          },
        ]),
      ],
      comments: [
        {
          body: `${CODERABBIT_SUMMARY_MARKER}\n\n## Walkthrough\n\nRefactors X.`,
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          body: 'Did you consider X?',
          createdAt: '2026-06-09T00:05:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unresolvedThreads.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].bodyExcerpt,
    'Did you consider X?',
  );
});

test('a non-CodeRabbit author whose comment starts with the summary marker is still surfaced', () => {
  // Codex review finding on #1488's own PR: isReviewSummaryComment matches by
  // body prefix alone, so without an author gate a human (or any other bot)
  // could evade the sweep by starting a comment with CodeRabbit's literal
  // marker text. Only a login in the configured advisory-bot identity set
  // (default: CodeRabbit/Codex) gets the exclusion -- a human posting the
  // same marker text does not qualify.
  const prs: MergedPrInput[] = [
    {
      number: 20,
      comments: [
        {
          body: `${CODERABBIT_SUMMARY_MARKER}\n\nNot actually CodeRabbit.`,
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'a-human' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(result.prs[0].unaddressedComments[0].author, 'a-human');
});

test('a CodeRabbit comment carrying both the summary marker and a rate-limit notice is still surfaced', () => {
  // Second Codex finding: E6 (disposition-non-review-notices) classifies a
  // combined summary+rate-limit comment as a non-review notice -- rejected,
  // never accepted as a summary -- so the sweep must not silently drop it
  // via the summary exclusion either (it would otherwise hide an
  // undispositioned notice, contrary to notices staying a genuine signal).
  const prs: MergedPrInput[] = [
    {
      number: 21,
      comments: [
        {
          body: `${CODERABBIT_SUMMARY_MARKER}\n\n> ## Review limit reached`,
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
        {
          body: '**Accepted** — coderabbitai[bot] summary walkthrough at HEAD aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa\n\n<!-- idd-skill-review-reply -->',
          createdAt: '2026-06-09T00:05:00Z',
          author: { login: 'kurone-kito' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'coderabbitai[bot]',
  );
});

test('#4181: a rate-limit summary that a trusted rejection names is not counted, even after the bot edited it', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4160,
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.deepEqual(result.prs, []);
});

test('#4181: the same rate-limit summary is still flagged for an unresolved thread on that PR', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4161,
        threads: [
          buildCommentThread(false, [
            {
              login: 'coderabbitai[bot]',
              body: 'This loop can deadlock.',
              createdAt: '2026-10-13T06:00:00Z',
            },
          ]),
        ],
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unresolvedThreads.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 0);
});

test('#4181: a rejection from an untrusted author does not clear the rate-limit summary', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4162,
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'a-human' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  // The summary stays counted; the untrusted rejection is itself a plain
  // human comment with no later disposition, so it is surfaced too.
  assert.deepEqual(
    result.prs[0].unaddressedComments.map((comment) => comment.author),
    ['coderabbitai[bot]', 'a-human'],
  );
});

test('#4181: the live rate-limit summary with no rejection stays counted', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4163,
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

// #4181: the live Codex usage-limit notice (comment 6134597929 on PR 4069) and
// a rejection that names it. Codex edits its status comment in place too.
const CODEX_OPTIONS = {
  ...OPTIONS,
  advisoryBotLogins: ['coderabbitai[bot]', 'chatgpt-codex-connector[bot]'],
};
const CODEX_USAGE_LIMIT_NOTICE = `You have reached your Codex usage limits for code reviews. You can see your limits in the [Codex usage dashboard](https://chatgpt.com/codex/cloud/settings/usage).
To continue using code reviews, you can upgrade your account or add credits to your account and enable them for code reviews in your [settings](https://chatgpt.com/codex/cloud/settings/code-review).`;
const CODEX_NOTICE_REJECTION =
  '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD e7897fea4c6d4a8fb23d043ab276261e77c89d4c (Codex usage limits for code reviews reached); this is not a completed review (source: #issuecomment-6134597929)\n\n<!-- idd-skill-review-reply -->';
// #4181: a Nitpick section that carries one embedded finding, appended to a
// rate-limit summary. A notice that embeds findings must stay counted.
const EMBEDDED_FINDING_SUFFIX = [
  '',
  '<details>',
  '<summary>🧹 Nitpick comments (1)</summary><blockquote>',
  '',
  '<details>',
  '<summary>src/x.mts (1)</summary><blockquote>',
  '',
  '`12-15`: _⚠️ Potential issue_ | _🟠 Major_ | _⚡ Quick win_',
  '',
  '**Guard the empty list before indexing.**',
  '',
  '</blockquote></details>',
  '',
  '</blockquote></details>',
  '',
  '<details>',
  '<summary>🤖 Prompt for all review comments with AI agents</summary>',
  '',
  'Verify each finding against the current code.',
  '',
  '</details>',
].join('\n');

test('#4181: a Codex usage-limit notice that a trusted rejection names is not counted', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4069,
        comments: [
          {
            id: 6134597929,
            body: CODEX_USAGE_LIMIT_NOTICE,
            createdAt: '2026-10-13T06:00:00Z',
            updatedAt: '2026-10-13T07:00:00Z',
            lastEditedAt: '2026-10-13T07:00:00Z',
            author: { login: 'chatgpt-codex-connector' },
          },
          {
            body: CODEX_NOTICE_REJECTION,
            createdAt: '2026-10-13T06:30:00Z',
            updatedAt: '2026-10-13T06:30:00Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    CODEX_OPTIONS,
  );
  assert.deepEqual(result.prs, []);
});

test('#4181: a trusted non-IDD rejection that names a rate-limit summary does not surface as feedback', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4164,
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'second-session' },
          },
        ],
      },
    ],
    { ...OPTIONS, trustedMarkerActors: ['kurone-kito', 'second-session'] },
  );
  assert.deepEqual(result.prs, []);
});

test('#4181: a rejection that names a different bot does not clear the rate-limit summary', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4165,
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: '**Rejected** — chatgpt-codex-connector[bot] did not review HEAD e977d0d6e1de2a03df5f92d00f69b1afff445d7c (review limit reached / rate limited); this is not a completed review (source: #issuecomment-6139874139)\n\n<!-- idd-skill-review-reply -->',
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'coderabbitai[bot]',
  );
});

test('#4181: a rate-limit summary that embeds a review finding stays counted despite a trusted rejection', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4166,
        comments: [
          {
            id: 6139874139,
            body: `${LIVE_RATE_LIMIT_SUMMARY}${EMBEDDED_FINDING_SUFFIX}`,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#4181: an unedited rate-limit summary that embeds a finding stays counted even through the sticky matcher', () => {
  // Copilot review on PR #4205: with lastEditedAt null the sticky matcher's
  // own path credits the notice, so the embedded-findings guard must also
  // apply to that path. updatedAt is restamped after the rejection, as F4
  // minimization does, so the later-disposition fallback does not apply and
  // only the sticky path is exercised.
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4170,
        comments: [
          {
            id: 6139874139,
            body: `${LIVE_RATE_LIMIT_SUMMARY}${EMBEDDED_FINDING_SUFFIX}`,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T09:00:00Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'coderabbitai[bot]',
  );
});

test('#4181: a human comment that quotes a rate-limit summary is not credited by a rejection', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4167,
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'a-human' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(result.prs[0].unaddressedComments[0].author, 'a-human');
});

test('#4181: an edited rejection does not clear an edited rate-limit summary', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4168,
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T07:10:00Z',
            lastEditedAt: '2026-10-13T07:10:00Z',
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'coderabbitai[bot]',
  );
});

test('#4181: an IDD-agent rejection credits a rate-limit summary even without a trusted-actor list', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 4169,
        comments: [
          {
            id: 6139874139,
            body: LIVE_RATE_LIMIT_SUMMARY,
            createdAt: '2026-10-13T06:41:13Z',
            updatedAt: '2026-10-13T08:49:20Z',
            lastEditedAt: '2026-10-13T08:31:07Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: LIVE_RATE_LIMIT_REJECTION,
            createdAt: '2026-10-13T06:58:49Z',
            updatedAt: '2026-10-13T06:58:49Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    { ...OPTIONS, trustedMarkerActors: [] },
  );
  assert.deepEqual(result.prs, []);
});

test('#3572 carries a trusted notice rejection across a restamped updatedAt', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 3572,
        comments: [
          {
            id: 100,
            body: RATE_LIMIT_NOTICE,
            createdAt: '2026-09-27T06:45:28Z',
            updatedAt: '2026-09-27T07:42:07Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: RATE_LIMIT_DISPOSITION,
            createdAt: '2026-09-27T07:34:18Z',
            updatedAt: '2026-09-27T07:34:18Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.deepEqual(result.prs, []);
});

test('#3572 keeps a notice visible without a trusted rejection', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 3572,
        comments: [
          {
            id: 100,
            body: RATE_LIMIT_NOTICE,
            createdAt: '2026-09-27T06:45:28Z',
            updatedAt: '2026-09-27T07:42:07Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3572 does not carry a rejection to a notice with another source id', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 3572,
        comments: [
          {
            id: 101,
            body: RATE_LIMIT_NOTICE,
            createdAt: '2026-09-27T06:45:28Z',
            updatedAt: '2026-09-27T07:42:07Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: RATE_LIMIT_DISPOSITION,
            createdAt: '2026-09-27T07:34:18Z',
            updatedAt: '2026-09-27T07:34:18Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3572 does not carry a known bot rejection when the bot is unconfigured', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 3572,
        comments: [
          {
            id: 100,
            body: RATE_LIMIT_NOTICE,
            createdAt: '2026-09-27T06:45:28Z',
            updatedAt: '2026-09-27T07:42:07Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: RATE_LIMIT_DISPOSITION,
            createdAt: '2026-09-27T07:34:18Z',
            updatedAt: '2026-09-27T07:34:18Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    {
      ...OPTIONS,
      advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
    },
  );
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3572 excludes the trusted disposition when its actor is not an IDD agent', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 3572,
        comments: [
          {
            id: 100,
            body: RATE_LIMIT_NOTICE,
            createdAt: '2026-09-27T06:45:28Z',
            updatedAt: '2026-09-27T07:42:07Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: RATE_LIMIT_DISPOSITION,
            createdAt: '2026-09-27T07:34:18Z',
            updatedAt: '2026-09-27T07:34:18Z',
            lastEditedAt: null,
            author: { login: 'reviewer' },
          },
        ],
      },
    ],
    {
      ...OPTIONS,
      iddAgentLogins: ['codex-agent'],
    },
  );
  assert.equal(result.prs[0].unaddressedComments.length, 2);
});

test('#3572 keeps a notice visible when its rejection was edited', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 3572,
        comments: [
          {
            id: 100,
            body: RATE_LIMIT_NOTICE,
            createdAt: '2026-09-27T06:45:28Z',
            updatedAt: '2026-09-27T07:42:07Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: RATE_LIMIT_DISPOSITION,
            createdAt: '2026-09-27T07:34:18Z',
            updatedAt: '2026-09-27T07:34:18Z',
            lastEditedAt: '2026-09-27T08:00:00Z',
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3572 keeps a notice visible once it is edited into non-notice content, even with an intact rejection', () => {
  // #4181 narrowed this case: an edit that keeps the terminal rate-limit notice
  // is now credited by its intact rejection, but an edit into content that is
  // no longer a notice still needs its own disposition.
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 3572,
        comments: [
          {
            body: 'A changed comment body with no notice marker.',
            createdAt: '2026-09-27T06:45:28Z',
            updatedAt: '2026-09-27T08:02:07Z',
            lastEditedAt: '2026-09-27T08:02:00Z',
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: RATE_LIMIT_DISPOSITION,
            createdAt: '2026-09-27T07:34:18Z',
            updatedAt: '2026-09-27T07:34:18Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3572 still surfaces a genuine review that replaces a dispositioned notice', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 3572,
        comments: [
          {
            id: 100,
            body: RATE_LIMIT_NOTICE,
            createdAt: '2026-09-27T06:45:28Z',
            updatedAt: '2026-09-27T07:42:07Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
          {
            body: RATE_LIMIT_DISPOSITION,
            createdAt: '2026-09-27T07:34:18Z',
            updatedAt: '2026-09-27T07:34:18Z',
            lastEditedAt: null,
            author: { login: 'kurone-kito' },
          },
          {
            body: 'Please address this genuine review finding.',
            createdAt: '2026-09-27T08:10:00Z',
            updatedAt: '2026-09-27T08:10:00Z',
            lastEditedAt: null,
            author: { login: 'coderabbitai[bot]' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].bodyExcerpt,
    'Please address this genuine review finding.',
  );
});

test('a CodeRabbit summary is still surfaced when advisoryBotLogins is configured to omit CodeRabbit', () => {
  // Third Codex finding (raised on this PR's own second review round): the
  // exclusion gates on the *configured* advisoryBotLogins set, not the
  // broader isKnownReviewBot recognition -- matching E6, which requires the
  // author to be in its own configured advisory-bot identities. A Codex-only
  // advisory policy (CodeRabbit deliberately not configured) makes E6 leave a
  // CodeRabbit summary undispositioned, so the sweep must surface it too
  // instead of still excluding it via a hardcoded/broader bot recognition.
  const codexOnlyOptions = {
    ...OPTIONS,
    advisoryBotLogins: ['chatgpt-codex-connector[bot]'],
  };
  const prs: MergedPrInput[] = [
    {
      number: 22,
      comments: [
        {
          body: `${CODERABBIT_SUMMARY_MARKER}\n\n## Walkthrough\n\nRefactors X.`,
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, codexOnlyOptions);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'coderabbitai[bot]',
  );
});

test('surfaces an unaddressed CHANGES_REQUESTED review body', () => {
  const prs: MergedPrInput[] = [
    {
      number: 9,
      reviews: [
        {
          body: 'please fix',
          url: 'https://example/r',
          state: 'CHANGES_REQUESTED',
          submittedAt: '2026-06-09T00:00:00Z',
          author: { login: 'a-human' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments[0].kind, 'review');
  assert.equal(result.prs[0].unaddressedComments[0].author, 'a-human');
  assert.equal(result.prs[0].unaddressedComments[0].advisoryBot, false);
});

test('surfaces a comment from a missing/unknown author with author null', () => {
  const prs: MergedPrInput[] = [
    {
      number: 16,
      comments: [
        {
          body: 'This still looks wrong.',
          createdAt: '2026-06-09T00:00:00Z',
          author: null,
        },
      ],
      reviews: [
        {
          body: 'please fix',
          state: 'CHANGES_REQUESTED',
          submittedAt: '2026-06-09T00:00:00Z',
          author: null,
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 2);
  for (const finding of result.prs[0].unaddressedComments) {
    assert.equal(finding.author, null);
    assert.equal(finding.advisoryBot, false);
  }
});

test('a COMMENTED (non-CHANGES_REQUESTED) review body is not feedback', () => {
  const prs: MergedPrInput[] = [
    {
      number: 10,
      reviews: [
        {
          // #3259: a non-primary-bot author, so this stays a test of the
          // state gate alone -- a COMMENTED review from the CONFIGURED
          // primary bot is covered separately below (its thread-less-body
          // classification is a distinct, now-tested surfacing path).
          body: 'overview',
          state: 'COMMENTED',
          submittedAt: '2026-06-09T00:00:00Z',
          author: { login: 'a-human' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

// #2194: a COMMENTED-state review from a configured advisory bot can still
// carry a real finding GitHub embeds directly in the review body -- an
// "Outside diff range comments" block, for content the diff-hunk view
// cannot host as a normal inline review comment.
test('a COMMENTED review with an outside-diff-range block is surfaced', () => {
  const prs: MergedPrInput[] = [
    {
      number: 20,
      reviews: [
        {
          body: '<details><summary>⚠️ Outside diff range comments (1)</summary>\n\nsome finding\n\n</details>',
          state: 'COMMENTED',
          submittedAt: '2026-08-19T00:00:00Z',
          url: 'https://example/r20',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(result.prs[0].unaddressedComments[0].kind, 'review');
  assert.equal(
    result.prs[0].unaddressedComments[0].author,
    'coderabbitai[bot]',
  );
  assert.equal(result.prs[0].unaddressedComments[0].advisoryBot, true);
});

test('a COMMENTED review from a configured advisory bot without an outside-diff-range block is not feedback', () => {
  const prs: MergedPrInput[] = [
    {
      number: 21,
      reviews: [
        {
          body: 'Reviewed the changes, no actionable comments posted.',
          state: 'COMMENTED',
          submittedAt: '2026-08-19T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('a COMMENTED review with an outside-diff-range block from a non-configured author is not feedback', () => {
  const prs: MergedPrInput[] = [
    {
      number: 22,
      reviews: [
        {
          body: '<details><summary>⚠️ Outside diff range comments (1)</summary>\n\nsome finding\n\n</details>',
          state: 'COMMENTED',
          submittedAt: '2026-08-19T00:00:00Z',
          author: { login: 'a-human' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('a COMMENTED review with an outside-diff-range count of 0 is not feedback', () => {
  const prs: MergedPrInput[] = [
    {
      number: 23,
      reviews: [
        {
          body: '<details><summary>⚠️ Outside diff range comments (0)</summary>\n\n</details>',
          state: 'COMMENTED',
          submittedAt: '2026-08-19T00:00:00Z',
          author: { login: 'coderabbitai[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

// --- kurone-kito/idd-skill#3259: thread-less Copilot review-body findings --
//
// Fixture trimmed (badge-image `<picture>` markup stripped, structural text
// kept) from the real PR #3196 review `5288008196` body, fetched live via
// `gh api repos/kurone-kito/idd-skill/pulls/3196/reviews` -- the same
// real-world fixture `tests/advisory-convergence.test.mts`'s own
// `V2_PREVIOUSLY_MISSED_1_BODY` uses.
const COPILOT_LOGIN = 'copilot-pull-request-reviewer[bot]';
const COPILOT_REVIEW_COMMIT = 'a5a56e57267540dc046659c600bcb7c62bdc3949';
const COPILOT_FINAL_HEAD = '8721e9fcb3cc7b33cd5dc9f3c616def626f81c9a';
const COPILOT_OTHER_COMMIT = '05a56e57267540dc046659c600bcb7c62bdc3949';
const COPILOT_REVIEW_SUBMITTED_AT = '2026-09-23T07:21:02Z';
const V2_PREVIOUSLY_MISSED_1_BODY = [
  '<!-- ccr-overview-v2 -->',
  '',
  '## Copilot review overview',
  '',
  '### Needs a closer look',
  '',
  'Address the documented instruction ambiguities and add the missing',
  'policy-schema coverage.',
  '',
  '**Review effort:** Lite',
  '**Findings:** None',
  '',
  '<details>',
  '<summary><strong>Previously missed (1)</strong></summary>',
  '',
  "In code that hasn't changed since last review",
  '',
  '<details>',
  '<summary>Add schema tests for valid and malformed union values</summary>',
  '',
  '`schemas/policy.schema.json:353`',
  '',
  'The new union constraints are not exercised through the policy schema.',
  '</details>',
  '</details>',
].join('\n');

function copilotReviewInput(
  overrides: Partial<SweepReviewInput> = {},
): SweepReviewInput {
  return {
    body: V2_PREVIOUSLY_MISSED_1_BODY,
    state: 'COMMENTED',
    submittedAt: COPILOT_REVIEW_SUBMITTED_AT,
    commitOid: COPILOT_REVIEW_COMMIT,
    author: { login: COPILOT_LOGIN },
    url: 'https://example/pr3196review',
    ...overrides,
  };
}

const CLEAN_COPILOT_BODY = [
  '<!-- ccr-overview-v2 -->',
  '',
  '## Copilot review overview',
  '',
  '**Review effort:** Lite',
  '**Findings:** None',
].join('\n');

function cleanCopilotReviewInput(
  overrides: Partial<SweepReviewInput> = {},
): SweepReviewInput {
  return copilotReviewInput({
    body: CLEAN_COPILOT_BODY,
    commitOid: COPILOT_FINAL_HEAD,
    itemCount: 0,
    ...overrides,
  });
}

test('#3259: a thread-less Copilot "Previously missed" finding is surfaced with no review-ack', () => {
  const prs: MergedPrInput[] = [
    { number: 30, reviews: [copilotReviewInput()] },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
  assert.equal(result.prs[0].unaddressedComments[0].kind, 'review');
  assert.equal(result.prs[0].unaddressedComments[0].author, COPILOT_LOGIN);
  assert.equal(result.prs[0].unaddressedComments[0].advisoryBot, true);
});

const CITATION_FREE_V2_BODY = [
  '<!-- ccr-overview-v2 -->',
  '<details>',
  '<summary><strong>Previously missed (1)</strong></summary>',
  '',
  '<details>',
  '<summary>Rename the helper</summary>',
  '',
  'The name reads poorly next to the neighbouring helper.',
  '</details>',
  '</details>',
].join('\n');

// #3942: a citation-free item is covered by the ack alone, so this case uses one.
test("#3259: a trusted review-ack naming the review's own commit, posted after it, clears the finding", () => {
  const prs: MergedPrInput[] = [
    {
      number: 31,
      reviews: [copilotReviewInput({ body: CITATION_FREE_V2_BODY })],
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `review-ack: some-agent ${COPILOT_REVIEW_COMMIT} 2026-09-23T08:00:00Z`,
          createdAt: '2026-09-23T08:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

// #3942: a cited finding (V2_PREVIOUSLY_MISSED_1_BODY names a file) needs its own
// stamped disposition, so a bare ack does not clear it, but a disposition does.
test('#3942: a bare review-ack does not clear a cited thread-less finding', () => {
  const prs: MergedPrInput[] = [
    {
      number: 33,
      reviews: [copilotReviewInput()],
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `review-ack: some-agent ${COPILOT_REVIEW_COMMIT} 2026-09-23T08:00:00Z`,
          createdAt: '2026-09-23T08:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
});

test('#3942: a stamped disposition after the review clears a cited thread-less finding', () => {
  const prs: MergedPrInput[] = [
    {
      number: 34,
      reviews: [copilotReviewInput()],
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `review-ack: some-agent ${COPILOT_REVIEW_COMMIT} 2026-09-23T08:00:00Z`,
          createdAt: '2026-09-23T08:00:00Z',
          lastEditedAt: null,
        },
        {
          author: { login: 'kurone-kito' },
          body: '**Accepted**: fixed in the PR.\n<!-- idd-skill-review-reply -->',
          createdAt: '2026-09-23T08:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('#3259: a review-ack naming a different commit does not clear the finding', () => {
  const differentCommit = '05a56e57267540dc046659c600bcb7c62bdc3949';
  const prs: MergedPrInput[] = [
    {
      number: 32,
      reviews: [copilotReviewInput()],
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `review-ack: some-agent ${differentCommit} 2026-09-23T08:00:00Z`,
          createdAt: '2026-09-23T08:00:00Z',
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3259: a review-ack from an untrusted author does not clear the finding', () => {
  const prs: MergedPrInput[] = [
    {
      number: 33,
      reviews: [copilotReviewInput()],
      comments: [
        {
          author: { login: 'random-user' },
          body: `review-ack: some-agent ${COPILOT_REVIEW_COMMIT} 2026-09-23T08:00:00Z`,
          createdAt: '2026-09-23T08:00:00Z',
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
});

test('#3259: a missing commitOid fails closed toward reporting, even with an otherwise-matching review-ack', () => {
  const prs: MergedPrInput[] = [
    {
      number: 34,
      reviews: [copilotReviewInput({ commitOid: null })],
      comments: [
        {
          author: { login: 'kurone-kito' },
          body: `review-ack: some-agent ${COPILOT_REVIEW_COMMIT} 2026-09-23T08:00:00Z`,
          createdAt: '2026-09-23T08:00:00Z',
          lastEditedAt: null,
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
});

test('#3259: a healthy Copilot review with no thread-less findings is not surfaced', () => {
  const prs: MergedPrInput[] = [
    { number: 35, reviews: [cleanCopilotReviewInput()] },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('#3564: an older thread-less finding is superseded by a later clean review on the verified effective head', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3507,
      headRefOid: COPILOT_FINAL_HEAD,
      reviews: [
        copilotReviewInput({
          commitOid: COPILOT_REVIEW_COMMIT,
          itemCount: 0,
        }),
        cleanCopilotReviewInput({
          submittedAt: '2026-09-27T05:30:00Z',
          url: 'https://example/pr3507/clean',
        }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('#3564: a later clean review on the same head supersedes an earlier thread-less finding', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3508,
      headRefOid: COPILOT_FINAL_HEAD,
      reviews: [
        copilotReviewInput({ commitOid: COPILOT_FINAL_HEAD }),
        cleanCopilotReviewInput({ submittedAt: '2026-09-27T05:31:00Z' }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 0);
});

test('#3564: a mixed CHANGES_REQUESTED primary review is not superseded', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3514,
      headRefOid: COPILOT_FINAL_HEAD,
      reviews: [
        copilotReviewInput({
          commitOid: COPILOT_REVIEW_COMMIT,
          state: 'CHANGES_REQUESTED',
        }),
        cleanCopilotReviewInput({ submittedAt: '2026-09-27T05:31:00Z' }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3564: a mixed outside-diff primary review is not superseded', () => {
  const options = {
    ...OPTIONS,
    advisoryBotLogins: [COPILOT_LOGIN],
  };
  const prs: MergedPrInput[] = [
    {
      number: 3515,
      headRefOid: COPILOT_FINAL_HEAD,
      reviews: [
        copilotReviewInput({
          commitOid: COPILOT_REVIEW_COMMIT,
          body: `${V2_PREVIOUSLY_MISSED_1_BODY}\n\n<details><summary>⚠️ Outside diff range comments (1)</summary>\n\nsome finding\n\n</details>`,
        }),
        cleanCopilotReviewInput({ submittedAt: '2026-09-27T05:32:00Z' }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, options);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3564: an off-head latest review does not supersede an older finding', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3509,
      headRefOid: COPILOT_FINAL_HEAD,
      reviews: [
        copilotReviewInput({ commitOid: COPILOT_REVIEW_COMMIT }),
        cleanCopilotReviewInput({ commitOid: COPILOT_OTHER_COMMIT }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3564: a missing effective head fails closed toward reporting', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3510,
      headRefOid: null,
      reviews: [
        copilotReviewInput({ commitOid: COPILOT_REVIEW_COMMIT }),
        cleanCopilotReviewInput(),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3564: an incomplete latest review count fails closed toward reporting', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3511,
      headRefOid: COPILOT_FINAL_HEAD,
      reviews: [
        copilotReviewInput({ commitOid: COPILOT_REVIEW_COMMIT }),
        cleanCopilotReviewInput({ itemCount: null }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#3564: a non-clean latest review leaves every historical finding visible', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3512,
      headRefOid: COPILOT_FINAL_HEAD,
      reviews: [
        copilotReviewInput({ commitOid: COPILOT_REVIEW_COMMIT }),
        copilotReviewInput({
          commitOid: COPILOT_FINAL_HEAD,
          submittedAt: '2026-09-27T05:32:00Z',
          url: 'https://example/pr3512/dirty',
        }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 2);
});

test('#3564: an unrecognized latest Copilot body remains fail-closed', () => {
  const prs: MergedPrInput[] = [
    {
      number: 3513,
      headRefOid: COPILOT_FINAL_HEAD,
      reviews: [
        copilotReviewInput({ commitOid: COPILOT_REVIEW_COMMIT }),
        cleanCopilotReviewInput({
          body: 'Reviewed the changes, no actionable comments posted.',
          submittedAt: '2026-09-27T05:33:00Z',
        }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 2);
});

test('#3259: an unrecognized-shape Copilot review is reported under the Copilot default', () => {
  const prs: MergedPrInput[] = [
    {
      number: 36,
      reviews: [
        copilotReviewInput({
          body: 'Reviewed the changes, no actionable comments posted.',
        }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments[0].kind, 'review');
});

test('#3259: an unrecognized-shape review is not reported when primaryBotLogin names a non-Copilot bot (author mismatch)', () => {
  const prs: MergedPrInput[] = [
    {
      number: 37,
      reviews: [
        copilotReviewInput({
          body: 'Reviewed the changes, no actionable comments posted.',
        }),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, {
    ...OPTIONS,
    primaryBotLogin: 'a-different-bot[bot]',
  });
  assert.equal(result.prs.length, 0);
});

test('#3259: an unrecognized-shape review from the CONFIGURED non-Copilot primary bot is still not reported (unrecognized-shape scoping is Copilot-default-only)', () => {
  const prs: MergedPrInput[] = [
    {
      number: 38,
      reviews: [
        {
          body: 'Reviewed the changes, no actionable comments posted.',
          state: 'COMMENTED',
          submittedAt: COPILOT_REVIEW_SUBMITTED_AT,
          commitOid: COPILOT_REVIEW_COMMIT,
          author: { login: 'a-different-bot[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, {
    ...OPTIONS,
    primaryBotLogin: 'a-different-bot[bot]',
  });
  assert.equal(result.prs.length, 0);
});

test('#3259: a suppressedCount>0 legacy-shape review from a configured non-Copilot primary bot is still reported', () => {
  const legacyBody = [
    '<details><summary>Suppressed comments (1)</summary>',
    '',
    'some finding',
    '',
    '</details>',
  ].join('\n');
  const prs: MergedPrInput[] = [
    {
      number: 39,
      reviews: [
        {
          body: legacyBody,
          state: 'COMMENTED',
          submittedAt: COPILOT_REVIEW_SUBMITTED_AT,
          commitOid: COPILOT_REVIEW_COMMIT,
          author: { login: 'a-different-bot[bot]' },
        },
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, {
    ...OPTIONS,
    primaryBotLogin: 'a-different-bot[bot]',
  });
  assert.equal(result.prs.length, 1);
});

test('summary aggregates across PRs and skips clean PRs', () => {
  const prs: MergedPrInput[] = [
    {
      number: 11,
      threads: [
        buildCommentThread(false, [
          { login: 'h', body: 'x', createdAt: '2026-06-09T00:00:00Z' },
        ]),
      ],
      comments: [
        {
          body: 'y',
          createdAt: '2026-06-09T00:00:00Z',
          author: { login: 'h' },
        },
      ],
    },
    {
      number: 12,
      threads: [
        buildCommentThread(true, [
          { login: 'h', body: 'z', createdAt: '2026-06-09T00:00:00Z' },
        ]),
      ],
    },
  ];
  const result = buildMergedPrFeedbackSweep(prs, OPTIONS);
  assert.equal(result.summary.prCount, 2);
  assert.equal(result.summary.flaggedPrCount, 1);
  assert.equal(result.summary.unresolvedThreadCount, 1);
  assert.equal(result.summary.unaddressedCommentCount, 1);
});

// ---------------------------------------------------------------------------
// #4162: the open-and-ready section
// ---------------------------------------------------------------------------

const OPEN_NOW_MS = Date.parse('2026-10-13T12:00:00Z');

function convergenceView(
  closingIssuesReferences: unknown,
  headRefName = 'feature/no-issue',
) {
  return {
    headSha: 'a'.repeat(40),
    headRefName,
    authorLogin: 'kurone-kito',
    url: '',
    closingIssuesReferences,
  };
}

function openPrFixture(): FakeProviderFixture {
  return {
    mergedChangeRequests: [],
    openChangeRequests: [
      { number: 10, title: 'ready one', body: '', url: 'https://x/pull/10' },
      { number: 11, title: 'not ready', body: '', url: 'https://x/pull/11' },
    ],
    changeRequestConvergenceViews: {
      10: convergenceView([{ number: 100 }]),
      11: convergenceView([]),
    },
    workItems: {
      10: {
        number: 10,
        title: 'ready one',
        body: '',
        state: 'open',
        createdAt: '2026-10-11T09:30:00Z',
      },
      11: {
        number: 11,
        title: 'not ready',
        body: '',
        state: 'open',
        createdAt: '2026-10-12T00:00:00Z',
      },
    },
  };
}

// Any provider method whose name starts like a write. The sweep must call
// none of them on any path.
const MUTATING_PORT_METHOD =
  /^(merge|post|close|reopen|add|remove|delete|update|create|edit|set|minimize|dismiss|request|resolveChangeRequestReviewThread)/i;

function recordingPort(fixture: FakeProviderFixture): {
  port: ProviderPort;
  calls: string[];
} {
  const calls: string[] = [];
  const inner = createFakeProviderAdapter(fixture);
  const port = new Proxy(inner, {
    get(target, property, receiver) {
      const value = Reflect.get(target, property, receiver);
      if (typeof value !== 'function') {
        return value;
      }
      return (...args: unknown[]) => {
        calls.push(String(property));
        return value.apply(target, args);
      };
    },
  });
  return { port, calls };
}

function assertNoMergeOrWrite(
  fixture: FakeProviderFixture,
  calls: string[],
): void {
  // Every merge method of the fake adapter (both *AtRepo variants and both
  // ambient ones, admin or not) appends to this recorder.
  assert.equal(fixture.mergedChangeRequestCalls, undefined);
  assert.deepEqual(fixture.postedComments ?? [], []);
  assert.deepEqual(fixture.closedWorkItems ?? [], []);
  assert.deepEqual(
    calls.filter((name) => MUTATING_PORT_METHOD.test(name)),
    [],
  );
}

function fakeReadiness(readyPrs: number[], draftPrs: number[] = []) {
  const seenArgv: string[][] = [];
  const check = (argv: string[]) => {
    seenArgv.push(argv);
    const pr = Number(argv[argv.indexOf('--pr') + 1]);
    return {
      ready: readyPrs.includes(pr) || draftPrs.includes(pr),
      branchCurrency: {
        mergeStateStatus: draftPrs.includes(pr) ? 'DRAFT' : 'CLEAN',
        mergeable: 'MERGEABLE',
      },
    };
  };
  return { check, seenArgv };
}

test('#4162: one ready and one not-ready open PR lists only the ready one, with its age', () => {
  const fixture = openPrFixture();
  const { port, calls } = recordingPort(fixture);
  const readiness = fakeReadiness([10]);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: readiness.check,
  });
  assert.deepEqual(report.openReadyPrs, [
    {
      number: 10,
      title: 'ready one',
      url: 'https://x/pull/10',
      openedAt: '2026-10-11T09:30:00Z',
      ageHours: 50,
    },
  ]);
  assert.deepEqual(report.openReadyUncheckedPrs, []);
  assert.equal(report.summary.openPrCount, 2);
  assert.equal(report.summary.openReadyPrCount, 1);
  assert.equal(report.summary.openReadyUncheckedCount, 0);
  // The PR closing an issue is checked against that claim issue; the PR
  // closing nothing is checked claimless.
  assert.deepEqual(readiness.seenArgv, [
    ['--pr', '10', '--owner', 'o', '--repo', 'r', '--claim-issue', '100'],
    ['--pr', '11', '--owner', 'o', '--repo', 'r', '--claimless'],
  ]);
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: with no ready open PR the section prints empty, in one line', () => {
  const fixture = openPrFixture();
  const { port, calls } = recordingPort(fixture);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: fakeReadiness([]).check,
  });
  assert.deepEqual(report.openReadyPrs, []);
  const lines = renderMergedPrSweepOutput(report).split('\n');
  const sectionLines = lines.filter((line) => line.includes('"openReadyPrs"'));
  assert.deepEqual(sectionLines, ['  "openReadyPrs": [],']);
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: a draft PR that passes every gate is not listed', () => {
  const fixture = openPrFixture();
  const { port, calls } = recordingPort(fixture);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: fakeReadiness([10], [11]).check,
  });
  assert.deepEqual(
    report.openReadyPrs?.map((pr) => pr.number),
    [10],
  );
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: a readiness failure and unusable closing references are listed as unchecked', () => {
  const fixture = openPrFixture();
  fixture.openChangeRequests?.push({
    number: 12,
    title: 'foreign closing ref',
    body: '',
    url: 'https://x/pull/12',
  });
  fixture.changeRequestConvergenceViews = {
    ...fixture.changeRequestConvergenceViews,
    12: convergenceView([
      { number: 5, repository: { name: 'other', owner: { login: 'o' } } },
    ]),
  };
  const { port, calls } = recordingPort(fixture);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: (argv) => {
      if (argv.includes('11')) {
        throw new Error('readiness exploded');
      }
      return {
        ready: true,
        branchCurrency: { mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' },
      };
    },
  });
  assert.deepEqual(
    report.openReadyPrs?.map((pr) => pr.number),
    [10],
  );
  assert.deepEqual(report.openReadyUncheckedPrs, [
    { number: 11, reason: 'readiness exploded' },
    {
      number: 12,
      reason:
        'closing issue references are unreadable or include an entry that is not an issue in this repository',
    },
  ]);
  assert.equal(report.summary.openReadyUncheckedCount, 2);
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: a missing createdAt leaves the age unknown', () => {
  assert.deepEqual(
    buildOpenReadySection(
      [
        { number: 1, title: 't', url: 'u', createdAt: null, ready: true },
        { number: 2, title: 't', url: 'u', createdAt: 'bad', ready: true },
        { number: 3, title: 't', url: 'u', createdAt: null, ready: false },
      ],
      OPEN_NOW_MS,
    ),
    [
      { number: 1, title: 't', url: 'u', openedAt: null, ageHours: null },
      { number: 2, title: 't', url: 'u', openedAt: 'bad', ageHours: null },
    ],
  );
});

test('#4162: readiness argv covers no, one, several, and unreadable closing issues', () => {
  const base = ['--pr', '7', '--owner', 'o', '--repo', 'r'];
  const noIssueHead = 'feature/no-issue';
  assert.deepEqual(
    openPrReadinessArgvCandidates(7, 'o', 'r', [], noIssueHead),
    [[...base, '--claimless']],
  );
  assert.deepEqual(
    openPrReadinessArgvCandidates(7, 'o', 'r', [{ number: 3 }], noIssueHead),
    [[...base, '--claim-issue', '3']],
  );
  assert.deepEqual(
    openPrReadinessArgvCandidates(
      7,
      'o',
      'r',
      [{ number: 3 }, { number: 4 }, { number: 3 }],
      noIssueHead,
    ),
    [
      [...base, '--claim-issue', '3', '--closing-issues', '3,4'],
      [...base, '--claim-issue', '4', '--closing-issues', '3,4'],
    ],
  );
  assert.equal(
    openPrReadinessArgvCandidates(7, 'o', 'r', null, noIssueHead),
    null,
  );
  // A readable same-repository issue next to a foreign or malformed entry
  // is an incomplete closing set, so the PR is not checked at all.
  assert.equal(
    openPrReadinessArgvCandidates(
      7,
      'o',
      'r',
      [
        { number: 3 },
        { number: 5, repository: { name: 'other', owner: { login: 'o' } } },
      ],
      noIssueHead,
    ),
    null,
  );
  assert.equal(
    openPrReadinessArgvCandidates(
      7,
      'o',
      'r',
      [{ number: 3 }, 'bad'],
      noIssueHead,
    ),
    null,
  );
});

// #4734: empty closing references do not establish a no-issue pull request.
// The head branch decides: an issue branch is checked against its claimed
// issue, a named non-issue branch stays claimless, and an unparseable head
// fails closed.
test('#4734: empty closing references are routed by the head branch', () => {
  const base = ['--pr', '7', '--owner', 'o', '--repo', 'r'];
  assert.deepEqual(
    openPrReadinessArgvCandidates(7, 'o', 'r', [], 'issue/12-some-slug'),
    [[...base, '--claim-issue', '12']],
  );
  assert.deepEqual(
    openPrReadinessArgvCandidates(7, 'o', 'r', [], 'issue/9007199254740991-x'),
    [[...base, '--claim-issue', '9007199254740991']],
  );
  // `issues/` and `issue-` are different prefixes, so they are no-issue names.
  for (const head of [
    'feature/x',
    'docs/no-issue',
    'release/1.x',
    'issues/12-x',
    'issue-12-x',
    '  feature/x',
  ]) {
    assert.deepEqual(
      openPrReadinessArgvCandidates(7, 'o', 'r', [], head),
      [[...base, '--claimless']],
      head,
    );
  }
  for (const head of [
    'issue/abc-x',
    'issue/-x',
    'issue/0-x',
    'issue/012-x',
    'issue/12',
    'issue/9007199254740992-x',
    // A hand-named near miss is not a canonical claimed branch, but a
    // claimless check would skip the claim on it, so it stays unchecked.
    'Issue/12-x',
    'ISSUE/12-x',
    '  issue/12-x',
    '',
    '   ',
    undefined,
    null,
    12,
  ]) {
    assert.equal(
      openPrReadinessArgvCandidates(7, 'o', 'r', [], head),
      null,
      String(head),
    );
  }
  // Non-empty references decide the argv, whatever the head branch says.
  assert.deepEqual(
    openPrReadinessArgvCandidates(7, 'o', 'r', [{ number: 3 }], 'issue/12-x'),
    [[...base, '--claim-issue', '3']],
  );
  assert.deepEqual(
    openPrReadinessArgvCandidates(7, 'o', 'r', [{ number: 3 }], 'issue/abc'),
    [[...base, '--claim-issue', '3']],
  );
});

test('#4162: a PR with a mixed closing-reference list is listed as unchecked', () => {
  const fixture = openPrFixture();
  fixture.changeRequestConvergenceViews = {
    ...fixture.changeRequestConvergenceViews,
    10: convergenceView([
      { number: 100 },
      { number: 5, repository: { name: 'other', owner: { login: 'o' } } },
    ]),
  };
  const { port, calls } = recordingPort(fixture);
  const readiness = fakeReadiness([10, 11]);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: readiness.check,
  });
  assert.deepEqual(
    report.openReadyPrs?.map((pr) => pr.number),
    [11],
  );
  assert.deepEqual(
    report.openReadyUncheckedPrs?.map((pr) => pr.number),
    [10],
  );
  assert.ok(readiness.seenArgv.every((argv) => !argv.includes('10')));
  assertNoMergeOrWrite(fixture, calls);
});

test('#4734: an issue-branch PR with empty closing references is checked with its claim issue, never claimless', () => {
  const fixture = openPrFixture();
  fixture.changeRequestConvergenceViews = {
    ...fixture.changeRequestConvergenceViews,
    11: convergenceView([], 'issue/11-empty-closing-refs'),
  };
  const { port, calls } = recordingPort(fixture);
  const readiness = fakeReadiness([10, 11]);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: readiness.check,
  });
  assert.deepEqual(
    report.openReadyPrs?.map((pr) => pr.number),
    [10, 11],
  );
  assert.deepEqual(report.openReadyUncheckedPrs, []);
  assert.deepEqual(
    readiness.seenArgv.filter(
      (argv) => argv[argv.indexOf('--pr') + 1] === '11',
    ),
    [['--pr', '11', '--owner', 'o', '--repo', 'r', '--claim-issue', '11']],
  );
  assertNoMergeOrWrite(fixture, calls);
});

test('#4734: a missing, unparseable, or near-miss head branch with empty closing references is unchecked, never ready', () => {
  for (const head of ['issue/abc-not-a-number', 'Issue/11-x', '']) {
    const fixture = openPrFixture();
    fixture.changeRequestConvergenceViews = {
      ...fixture.changeRequestConvergenceViews,
      11: convergenceView([], head),
    };
    const { port, calls } = recordingPort(fixture);
    const readiness = fakeReadiness([10, 11]);
    const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
      port,
      owner: 'o',
      repo: 'r',
      nowMs: OPEN_NOW_MS,
      readiness: readiness.check,
    });
    assert.deepEqual(
      report.openReadyPrs?.map((pr) => pr.number),
      [10],
      head,
    );
    assert.deepEqual(
      report.openReadyUncheckedPrs?.map((pr) => pr.number),
      [11],
      head,
    );
    assert.match(
      report.openReadyUncheckedPrs?.[0]?.reason ?? '',
      /head branch/,
      head,
    );
    assert.ok(
      readiness.seenArgv.every(
        (argv) => argv[argv.indexOf('--pr') + 1] !== '11',
      ),
      head,
    );
    assertNoMergeOrWrite(fixture, calls);
  }
});

test('#4734: unreadable closing references keep the closing-reference reason', () => {
  const fixture = openPrFixture();
  fixture.changeRequestConvergenceViews = {
    ...fixture.changeRequestConvergenceViews,
    11: convergenceView(null, 'issue/11-x'),
  };
  const { port, calls } = recordingPort(fixture);
  const readiness = fakeReadiness([10, 11]);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: readiness.check,
  });
  assert.deepEqual(
    report.openReadyUncheckedPrs?.map((pr) => pr.number),
    [11],
  );
  assert.match(
    report.openReadyUncheckedPrs?.[0]?.reason ?? '',
    /closing issue references/,
  );
  assert.ok(
    readiness.seenArgv.every((argv) => argv[argv.indexOf('--pr') + 1] !== '11'),
  );
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: several closing issues are tried in turn and the first ready result lists the PR', () => {
  const fixture = openPrFixture();
  fixture.openChangeRequests = [fixture.openChangeRequests?.[0]].filter(
    (pr) => pr !== undefined,
  );
  fixture.changeRequestConvergenceViews = {
    10: convergenceView([{ number: 100 }, { number: 101 }]),
  };
  const { port, calls } = recordingPort(fixture);
  const tried: string[] = [];
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: (argv) => {
      const claimIssue = argv[argv.indexOf('--claim-issue') + 1];
      tried.push(claimIssue);
      return {
        ready: claimIssue === '101',
        branchCurrency: { mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' },
      };
    },
  });
  assert.deepEqual(tried, ['100', '101']);
  assert.deepEqual(
    report.openReadyPrs?.map((pr) => pr.number),
    [10],
  );
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: an explicit --pr run skips the open-and-ready section', () => {
  const fixture = openPrFixture();
  const { port, calls } = recordingPort(fixture);
  const readiness = fakeReadiness([10]);
  const report = runMergedPrFeedbackSweep(parseArgs(['--pr', '5']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: readiness.check,
  });
  assert.equal(report.openReadyPrs, null);
  assert.equal(report.openReadyUncheckedPrs, null);
  assert.equal(report.summary.openPrCount, null);
  assert.deepEqual(readiness.seenArgv, []);
  assert.ok(!calls.includes('listOpenChangeRequests'));
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: the real readiness collector over the fake port makes no merge call on its failure path', () => {
  const fixture = openPrFixture();
  const { port, calls } = recordingPort(fixture);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: createOpenPrReadiness(
      port,
      () => null,
      () => null,
    ),
  });
  // The fixture carries no readiness snapshot, so the real collector fails
  // on each PR after its first reads; both PRs land in unchecked.
  assert.deepEqual(report.openReadyPrs, []);
  assert.deepEqual(
    report.openReadyUncheckedPrs?.map((pr) => pr.number),
    [10, 11],
  );
  assert.ok(calls.includes('getChangeRequestReadinessSnapshot'));
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: the sweep source has no merge call', () => {
  const source = readFileSync(
    new URL('../src/scripts/merged-pr-feedback-sweep.mts', import.meta.url),
    'utf8',
  );
  assert.doesNotMatch(source, /\.\s*merge\w*\s*\(/);
  assert.doesNotMatch(source, /['"`]merge['"`]/);
});

test('#4162: every readiness argv the sweep builds passes the real readiness parser', () => {
  for (const references of [
    [],
    [{ number: 3 }],
    [{ number: 3 }, { number: 4 }],
  ]) {
    for (const head of ['issue/7-x', 'feature/no-issue']) {
      for (const argv of openPrReadinessArgvCandidates(
        7,
        'o',
        'r',
        references,
        head,
      ) ?? []) {
        const parsed = parseReadinessArgs(argv);
        assert.equal(parsed.prNumber, 7);
        assert.equal(parsed.owner, 'o');
        assert.equal(parsed.repo, 'r');
      }
    }
  }
  const [first, second] =
    openPrReadinessArgvCandidates(
      7,
      'o',
      'r',
      [{ number: 3 }, { number: 4 }],
      'feature/no-issue',
    ) ?? [];
  assert.equal(parseReadinessArgs(first).claimIssueNumber, 3);
  assert.deepEqual(parseReadinessArgs(second).closingIssueNumbers, [3, 4]);
  assert.equal(
    parseReadinessArgs(
      (openPrReadinessArgvCandidates(7, 'o', 'r', [], 'feature/no-issue') ??
        [])[0],
    ).claimless,
    true,
  );
  // #4734: an issue branch with empty references is claim-bound, not claimless.
  const [claimBound] =
    openPrReadinessArgvCandidates(7, 'o', 'r', [], 'issue/7-x') ?? [];
  assert.equal(parseReadinessArgs(claimBound).claimIssueNumber, 7);
  assert.equal(parseReadinessArgs(claimBound).claimless, false);
});

test('#4162: a failure on one claim issue does not hide a ready result on another, and a failed age read still lists the PR', () => {
  const fixture = openPrFixture();
  fixture.openChangeRequests = [fixture.openChangeRequests?.[0]].filter(
    (pr) => pr !== undefined,
  );
  fixture.changeRequestConvergenceViews = {
    10: convergenceView([{ number: 100 }, { number: 101 }]),
  };
  fixture.workItemErrors = {
    10: { category: 'unavailable', message: 'age read failed' },
  };
  const { port, calls } = recordingPort(fixture);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: (argv) => {
      if (argv[argv.indexOf('--claim-issue') + 1] === '100') {
        throw new Error('first candidate failed');
      }
      return {
        ready: true,
        branchCurrency: { mergeStateStatus: 'CLEAN', mergeable: 'MERGEABLE' },
      };
    },
  });
  assert.deepEqual(report.openReadyPrs, [
    {
      number: 10,
      title: 'ready one',
      url: 'https://x/pull/10',
      openedAt: null,
      ageHours: null,
    },
  ]);
  assert.deepEqual(report.openReadyUncheckedPrs, []);
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: the summary-body section lists only the ready PR, with its age', () => {
  const fixture = openPrFixture();
  const { port, calls } = recordingPort(fixture);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: fakeReadiness([10]).check,
  });
  assert.equal(
    renderOpenReadySection(
      report.openReadyPrs ?? [],
      report.openReadyUncheckedPrs ?? [],
    ),
    [
      OPEN_READY_SECTION_HEADING,
      '',
      '- [#10](https://x/pull/10) ready one (open 50 h)',
      '',
    ].join('\n'),
  );
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: the summary-body section with no ready PR is one line under its heading', () => {
  const section = renderOpenReadySection([]);
  const body = section
    .split('\n')
    .slice(1)
    .filter((line) => line !== '');
  assert.deepEqual(body, [OPEN_READY_SECTION_EMPTY_LINE]);
  assert.ok(section.startsWith(`${OPEN_READY_SECTION_HEADING}\n`));
});

test('#4162: the summary-body section escapes titles, shows an unknown age, and flags unchecked PRs', () => {
  assert.equal(
    renderOpenReadySection(
      [
        {
          number: 3,
          title: 'fix *bold* [link]\nnext',
          url: '',
          openedAt: null,
          ageHours: null,
        },
      ],
      [{ number: 4, reason: 'boom' }],
    ),
    [
      OPEN_READY_SECTION_HEADING,
      '',
      '- #3 fix \\*bold\\* \\[link\\] next (open for an unknown time)',
      '',
      'Readiness could not be checked for #4, so this section may be incomplete.',
      '',
    ].join('\n'),
  );
});

test('#4162: a ready report is listed only when its merge state passes F1', () => {
  const states = [
    'CLEAN',
    'BEHIND',
    'DIRTY',
    'BLOCKED',
    'UNSTABLE',
    'UNKNOWN',
    'HAS_HOOKS',
    'DRAFT',
    '',
  ];
  const fixture: FakeProviderFixture = {
    mergedChangeRequests: [],
    openChangeRequests: states.map((_, index) => ({
      number: 20 + index,
      title: `pr ${20 + index}`,
      body: '',
      url: `https://x/pull/${20 + index}`,
    })),
    changeRequestConvergenceViews: Object.fromEntries(
      states.map((_, index) => [20 + index, convergenceView([])]),
    ),
  };
  const { port, calls } = recordingPort(fixture);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: (argv) => ({
      ready: true,
      branchCurrency: {
        mergeStateStatus: states[Number(argv[argv.indexOf('--pr') + 1]) - 20],
        mergeable: 'MERGEABLE',
      },
    }),
  });
  assert.deepEqual(
    report.openReadyPrs?.map((pr) => pr.number),
    [20, 21],
  );
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: a CLEAN or BEHIND report is listed only once mergeable resolves to MERGEABLE', () => {
  const cases: [string, string | undefined][] = [
    ['CLEAN', 'MERGEABLE'],
    ['CLEAN', 'UNKNOWN'],
    ['CLEAN', undefined],
    ['BEHIND', 'MERGEABLE'],
    ['BEHIND', 'CONFLICTING'],
    ['BEHIND', 'UNKNOWN'],
  ];
  const fixture: FakeProviderFixture = {
    mergedChangeRequests: [],
    openChangeRequests: cases.map((_, index) => ({
      number: 40 + index,
      title: `pr ${40 + index}`,
      body: '',
      url: `https://x/pull/${40 + index}`,
    })),
    changeRequestConvergenceViews: Object.fromEntries(
      cases.map((_, index) => [40 + index, convergenceView([])]),
    ),
  };
  const { port, calls } = recordingPort(fixture);
  const report = runMergedPrFeedbackSweep(parseArgs(['--days', '7']), {
    port,
    owner: 'o',
    repo: 'r',
    nowMs: OPEN_NOW_MS,
    readiness: (argv) => {
      const [mergeStateStatus, mergeable] =
        cases[Number(argv[argv.indexOf('--pr') + 1]) - 40];
      return { ready: true, branchCurrency: { mergeStateStatus, mergeable } };
    },
  });
  assert.deepEqual(
    report.openReadyPrs?.map((pr) => pr.number),
    [40, 43],
  );
  assertNoMergeOrWrite(fixture, calls);
});

test('#4162: identity override flags reach every readiness check', () => {
  const fixture = openPrFixture();
  const { port, calls } = recordingPort(fixture);
  const readiness = fakeReadiness([10]);
  runMergedPrFeedbackSweep(
    parseArgs([
      '--days',
      '7',
      '--trusted-marker-logins',
      'alice,bob',
      '--advisory-bot-logins',
      'bot-a[bot]',
      '--idd-agent-logins',
      'agent-x',
    ]),
    {
      port,
      owner: 'o',
      repo: 'r',
      nowMs: OPEN_NOW_MS,
      readiness: readiness.check,
    },
  );
  const identity = [
    '--trusted-marker-logins',
    'alice,bob',
    '--advisory-bot-logins',
    'bot-a[bot]',
    '--idd-agent-logins',
    'agent-x',
  ];
  assert.deepEqual(readiness.seenArgv, [
    [
      '--pr',
      '10',
      '--owner',
      'o',
      '--repo',
      'r',
      '--claim-issue',
      '100',
      ...identity,
    ],
    ['--pr', '11', '--owner', 'o', '--repo', 'r', '--claimless', ...identity],
  ]);
  // The forwarded argv still passes the real readiness parser.
  for (const argv of readiness.seenArgv) {
    const parsed = parseReadinessArgs(argv);
    assert.equal(parsed.trustedMarkerLogins, 'alice,bob');
    assert.equal(parsed.advisoryBotLogins, 'bot-a[bot]');
    assert.equal(parsed.iddAgentLogins, 'agent-x');
  }
  assert.deepEqual(
    openPrReadinessIdentityArgv({
      trustedMarkerLogins: '',
      advisoryBotLogins: ' ',
      iddAgentLogins: '',
    }),
    [],
  );
  assertNoMergeOrWrite(fixture, calls);
});

// --- #4161: the weekly summary issue body -------------------------------

const NO_FLAGGED_SUMMARY = {
  flaggedPrCount: 0,
  unresolvedThreadCount: 0,
  unaddressedCommentCount: 0,
};

const RUN_DATE = '2026-10-13';

// The score footer the issue-authoring contract defines, written out literally
// so a drift in the renderer fails the exact-body tests (issue #4308).
const WEEKLY_FOOTER = [
  '---',
  '',
  '_Autopilot suitability: 1 / 5 -- higher is more autopilot-suitable;',
  'below the configured floor is human-oriented._',
  '',
  '<!-- idd-skill-autopilot-suitability: 1 -->',
].join('\n');

test('parseArgs: --issue-body is a boolean that defaults to false', () => {
  assert.equal(parseArgs(['--issue-body']).issueBody, true);
  assert.equal(parseArgs([]).issueBody, false);
});

test('renderWeeklySweepIssueBody: the title constant is the agreed summary title', () => {
  assert.equal(WEEKLY_SWEEP_ISSUE_TITLE, 'Merged-PR feedback sweep (weekly)');
});

test('renderWeeklySweepIssueBody: nothing open, with the count checked, says so in one line', () => {
  const body = renderWeeklySweepIssueBody(
    { prs: [], summary: { prCount: 3, ...NO_FLAGGED_SUMMARY } },
    {
      sinceDate: '2026-10-06',
      scanLimit: 500,
      enumeratedCount: 3,
      generatedOn: RUN_DATE,
    },
  );
  assert.equal(
    body,
    `None are open as of 2026-10-13 (UTC): none of the 3 pull requests merged since 2026-10-06 has unresolved review threads or unaddressed comments.\n\n${WEEKLY_FOOTER}\n`,
  );
});

test('renderWeeklySweepIssueBody: a window with no merges says the scan found none', () => {
  const body = renderWeeklySweepIssueBody(
    { prs: [], summary: { prCount: 0, ...NO_FLAGGED_SUMMARY } },
    {
      sinceDate: '2026-10-06',
      scanLimit: 500,
      enumeratedCount: 0,
      generatedOn: RUN_DATE,
    },
  );
  assert.equal(
    body,
    `None are open as of 2026-10-13 (UTC): the scan found no pull request merged since 2026-10-06.\n\n${WEEKLY_FOOTER}\n`,
  );
});

test('renderWeeklySweepIssueBody: an explicit PR list with no date names the scanned set and no cap', () => {
  const body = renderWeeklySweepIssueBody(
    { prs: [], summary: { prCount: 2, ...NO_FLAGGED_SUMMARY } },
    {
      sinceDate: null,
      scanLimit: null,
      enumeratedCount: 2,
      generatedOn: RUN_DATE,
    },
  );
  assert.equal(
    body,
    `None are open as of 2026-10-13 (UTC): none of the 2 pull requests in the scanned set has unresolved review threads or unaddressed comments.\n\n${WEEKLY_FOOTER}\n`,
  );
});

test('renderWeeklySweepIssueBody: an enumeration that reached the cap says so, even when nothing is open', () => {
  const body = renderWeeklySweepIssueBody(
    { prs: [], summary: { prCount: 500, ...NO_FLAGGED_SUMMARY } },
    {
      sinceDate: '2026-10-06',
      scanLimit: 500,
      enumeratedCount: 500,
      generatedOn: RUN_DATE,
    },
  );
  assert.match(
    body,
    /^None are open as of 2026-10-13 \(UTC\): none of the 500 pull requests /,
  );
  assert.match(
    body,
    /The scan reached its limit of 500 pull requests, so some merges in the window may not have been checked\./,
  );
  // Two summary lines, a blank line, the six-line footer, and its newline.
  assert.equal(body.split('\n').length, 10);
});

test('renderWeeklySweepIssueBody: the cap is named only when the enumeration reached it', () => {
  const body = renderWeeklySweepIssueBody(
    { prs: [], summary: { prCount: 3, ...NO_FLAGGED_SUMMARY } },
    {
      sinceDate: '2026-10-06',
      scanLimit: 500,
      enumeratedCount: 3,
      generatedOn: RUN_DATE,
    },
  );
  assert.doesNotMatch(body, /limit/);
});

test('renderWeeklySweepIssueBody: the report ends with the contract footer, scored below the default floor (issues #4283 and #4308)', () => {
  const body = renderWeeklySweepIssueBody(
    { prs: [], summary: { prCount: 3, ...NO_FLAGGED_SUMMARY } },
    {
      sinceDate: '2026-10-06',
      scanLimit: 500,
      enumeratedCount: 3,
      generatedOn: RUN_DATE,
    },
  );
  assert.ok(
    body.endsWith(`\n\n${WEEKLY_FOOTER}\n`),
    'the footer closes the body after one blank line',
  );
  // The visible line is a mirror of the marker, so it must name the same score.
  const visible = /_Autopilot suitability:\s*([0-9]+)\s*\/\s*5/.exec(body);
  const score = parseAutopilotSuitability(body);
  assert.equal(score, 1);
  assert.equal(Number(visible?.[1]), score);
  // Below the default floor only: at floor 1 the score no longer routes the
  // report, and the blocked-by-human label is what holds in every mode.
  assert.ok(
    score !== null && score < DEFAULT_AUTOPILOT_SUITABILITY_FLOOR,
    'the footer score must sit below the default autopilot floor',
  );
});

test('buildWeeklyBodyOptions: an explicit PR list carries no cap, and a window carries its limit', () => {
  const explicit = buildWeeklyBodyOptions({
    usingExplicitPrs: true,
    limit: 500,
    sinceDate: null,
    enumeratedCount: 2,
    generatedOn: RUN_DATE,
  });
  assert.equal(explicit.scanLimit, null);
  const windowed = buildWeeklyBodyOptions({
    usingExplicitPrs: false,
    limit: 500,
    sinceDate: '2026-10-06',
    enumeratedCount: 500,
    generatedOn: RUN_DATE,
  });
  assert.equal(windowed.scanLimit, 500);
  assert.equal(windowed.enumeratedCount, 500);
  assert.equal(windowed.generatedOn, RUN_DATE);
});

test('renderWeeklySweepIssueBody: a non-empty result lists each flagged PR with counts and no comment text', () => {
  const result: MergedPrSweepResult = {
    prs: [
      {
        number: 1234,
        mergedAt: '2026-10-09T12:00:00Z',
        mergeCommit: null,
        unresolvedThreads: [
          {
            url: 'https://example.invalid/thread-1',
            author: 'coderabbitai[bot]',
            advisoryBot: true,
            path: 'a.ts',
            bodyExcerpt: 'please rename this helper',
            dispositioned: false,
          },
        ],
        unaddressedComments: [
          {
            url: 'https://example.invalid/comment-1',
            author: 'someone',
            advisoryBot: false,
            kind: 'comment',
            bodyExcerpt: 'nit: spacing',
          },
          {
            url: 'https://example.invalid/review-1',
            author: 'someone',
            advisoryBot: false,
            kind: 'review',
            bodyExcerpt: 'second note',
          },
        ],
      },
      {
        number: 1240,
        mergedAt: null,
        mergeCommit: null,
        unresolvedThreads: [],
        unaddressedComments: [
          {
            url: 'https://example.invalid/comment-2',
            author: 'someone',
            advisoryBot: false,
            kind: 'comment',
            bodyExcerpt: 'one more',
          },
        ],
      },
    ],
    summary: {
      prCount: 7,
      flaggedPrCount: 2,
      unresolvedThreadCount: 1,
      unaddressedCommentCount: 3,
    },
  };
  const body = renderWeeklySweepIssueBody(result, {
    sinceDate: '2026-10-06',
    scanLimit: 500,
    enumeratedCount: 7,
    generatedOn: RUN_DATE,
  });
  assert.equal(
    body,
    [
      'Open feedback as of 2026-10-13 (UTC): 2 of 7 pull requests merged since 2026-10-06 with unresolved review threads or unaddressed comments.',
      '',
      '- PR 1234 (merged 2026-10-09): 1 unresolved review thread, 2 unaddressed comments.',
      '- PR 1240: 0 unresolved review threads, 1 unaddressed comment.',
      '',
      WEEKLY_FOOTER,
      '',
    ].join('\n'),
  );
  // Plain "PR n" only: a "#n" in the body would cross-reference the pull request.
  assert.doesNotMatch(body, /#\d/);
  // Only numbers, dates, and counts are rendered, never comment text.
  for (const excerpt of [
    'please rename',
    'nit: spacing',
    'second note',
    'one more',
  ]) {
    assert.equal(body.includes(excerpt), false, `leaked: ${excerpt}`);
  }
});

// --- #4161: the summary workflow file, read through the YAML subset reader ---

const SWEEP_WORKFLOW = new URL(
  '../.github/workflows/merged-pr-feedback-sweep.yml',
  import.meta.url,
);
function rawWorkflowStepBlock(
  lines: readonly string[],
  jobName: string,
  stepName: string,
): readonly string[] {
  const jobHeader = `  ${jobName}:`;
  const jobStart = lines.indexOf(jobHeader);
  assert.notEqual(jobStart, -1, `job ${jobName} must be present`);
  const nextJobStart = lines.findIndex(
    (line, index) => index > jobStart && /^ {2}[\w-]+:\s*$/.test(line),
  );
  const jobEnd = nextJobStart === -1 ? lines.length : nextJobStart;
  const stepsHeader = lines.findIndex(
    (line, index) =>
      index > jobStart && index < jobEnd && line === '    steps:',
  );
  assert.notEqual(stepsHeader, -1, `steps must be present in job ${jobName}`);
  const stepHeader = `      - name: ${stepName}`;
  const stepStarts = lines
    .map((line, index) =>
      index > stepsHeader && index < jobEnd && line === stepHeader ? index : -1,
    )
    .filter((index) => index !== -1);
  assert.equal(
    stepStarts.length,
    1,
    `expected exactly one step ${JSON.stringify(stepName)} in job ${jobName}`,
  );
  const start = stepStarts[0];
  assert.notEqual(start, undefined);
  const nextStep = lines.findIndex(
    (line, index) => index > start && index < jobEnd && /^ {6}- /.test(line),
  );
  return lines.slice(start, nextStep === -1 ? jobEnd : nextStep);
}

test('raw setup-node lookup stays in the named job step', () => {
  const setupNodeUse = setupNodeUseLine('a'.repeat(40));
  const lines = [
    'jobs:',
    '  other:',
    '    steps:',
    '      - name: Set up Node.js',
    '        uses: actions/setup-node@not-a-pin',
    '  render:',
    '    steps:',
    '      - name: Set up Node.js',
    '        # actions/setup-node@ in a comment is not a use',
    '',
    setupNodeUse,
    '      - name: Render',
  ];
  const setupStep = rawWorkflowStepBlock(lines, 'render', 'Set up Node.js');
  const setupUseLines = setupStep.filter(
    (line) =>
      !line.trimStart().startsWith('#') && line.includes('actions/setup-node@'),
  );
  assert.deepEqual(setupUseLines, [setupNodeUse]);
});

/** A plain copy of a parsed mapping, so assertions compare values, not prototypes. */
function plain(value: unknown): unknown {
  return JSON.parse(JSON.stringify(value));
}

function readSweepWorkflow(): Record<string, unknown> {
  const parsed = parseWorkflowYamlSubset(readFileSync(SWEEP_WORKFLOW, 'utf8'));
  assert.equal(
    parsed.ok,
    true,
    parsed.ok ? '' : `refused: ${parsed.violation.construct}`,
  );
  return plain(parsed.value) as Record<string, unknown>;
}

interface SweepWorkflowStep {
  name?: string;
  uses?: string;
  run?: string;
  with?: Record<string, string>;
}

interface SweepWorkflowJob {
  if?: string;
  needs?: string;
  env?: Record<string, string>;
  permissions?: Record<string, string>;
  outputs?: Record<string, string>;
  'runs-on'?: string;
  'timeout-minutes'?: string;
  steps: SweepWorkflowStep[];
}

function sweepJob(name: string): SweepWorkflowJob {
  const jobs = readSweepWorkflow().jobs as Record<string, SweepWorkflowJob>;
  const job = jobs[name];
  assert.ok(job, `missing job: ${name}`);
  return job;
}

function stepNamed(job: SweepWorkflowJob, name: string): SweepWorkflowStep {
  const found = job.steps.find((step) => step.name === name);
  assert.ok(found, `missing step: ${name}`);
  return found;
}

/** Assert that each expected line appears, trimmed, in the given order. */
function assertLinesInOrder(script: string, expected: readonly string[]): void {
  const lines = script.split('\n').map((line) => line.trim());
  let from = 0;
  for (const want of expected) {
    const at = lines.indexOf(want, from);
    assert.notEqual(at, -1, `missing, or out of order: ${want}`);
    from = at + 1;
  }
}

test('the summary workflow runs on a weekly schedule and on manual dispatch, with least-privilege defaults and no other triggers', () => {
  const workflow = readSweepWorkflow();
  assert.deepEqual(Object.keys(workflow).sort(), [
    'concurrency',
    'jobs',
    'name',
    'on',
    'permissions',
  ]);
  assert.deepEqual(workflow.on, {
    schedule: [{ cron: '0 6 * * 1' }],
    workflow_dispatch: null,
  });
  assert.deepEqual(plain(workflow.permissions), {});
  assert.deepEqual(workflow.concurrency, {
    group: 'merged-pr-feedback-sweep',
    'cancel-in-progress': 'false',
  });
  assert.deepEqual(Object.keys(plain(workflow.jobs) as object), [
    'render',
    'write',
  ]);
});

test('the render job is read-only and holds the pull-request read the listing needs', () => {
  const job = sweepJob('render');
  assert.equal('if' in job, false, 'the render job must not be gated off');
  assert.deepEqual(job.permissions, {
    contents: 'read',
    'pull-requests': 'read',
  });
  assert.equal(job['runs-on'], 'ubuntu-latest');
  assert.equal(job['timeout-minutes'], '20');
  assert.match(String(job.env?.GH_TOKEN), /^\$\{\{ github\.token \}\}$/);
  assert.match(
    String(job.env?.GH_ENTERPRISE_TOKEN),
    /^\$\{\{ github\.token \}\}$/,
  );
  assert.match(
    String(job.outputs?.body_b64),
    /^\$\{\{ steps\.render\.outputs\.body_b64 \}\}$/,
  );
});

test('the write job holds only the issue write, publishes only from the default branch, checks out nothing, and waits for the render job', () => {
  const job = sweepJob('write');
  assert.equal(job.if, "github.ref == 'refs/heads/main'");
  assert.equal(job.needs, 'render');
  assert.deepEqual(job.permissions, { issues: 'write' });
  assert.equal(job['runs-on'], 'ubuntu-latest');
  assert.equal(job['timeout-minutes'], '10');
  assert.equal(job.env?.SWEEP_ISSUE_TITLE, WEEKLY_SWEEP_ISSUE_TITLE);
  assert.match(String(job.env?.GH_TOKEN), /^\$\{\{ github\.token \}\}$/);
  assert.match(
    String(job.env?.GH_ENTERPRISE_TOKEN),
    /^\$\{\{ github\.token \}\}$/,
  );
  assert.match(
    String(job.env?.BODY_B64),
    /^\$\{\{ needs\.render\.outputs\.body_b64 \}\}$/,
  );
  assert.deepEqual(
    job.steps.map((step) => step.name),
    ['Create or update the summary issue'],
  );
  assert.deepEqual(
    job.steps.map((step) => step.uses ?? null),
    [null],
    'the write job must not check out or use any action',
  );
  assert.doesNotMatch(String(job.steps[0].run), /\bnode\b/);
});

test('the render job has three named steps, with pinned actions and a checkout without persisted credentials', () => {
  const job = sweepJob('render');
  const sharedPin = readSharedSetupNodePin();
  const rawLines = readFileSync(SWEEP_WORKFLOW, 'utf8').split(/\r?\n/);
  const setupStep = rawWorkflowStepBlock(rawLines, 'render', 'Set up Node.js');
  const rawUsesLines = setupStep.filter(
    (line) =>
      !line.trimStart().startsWith('#') && line.includes('actions/setup-node@'),
  );
  assert.equal(
    rawUsesLines.length,
    1,
    'render setup-node step must have exactly one uses line',
  );
  const rawUsesLine = rawUsesLines.at(0);
  assert.ok(rawUsesLine, 'render setup-node step must have a uses line');
  const rawUsesMatch = SETUP_NODE_USE_LINE.exec(rawUsesLine);
  assert.ok(
    rawUsesMatch,
    'render setup-node step must use a 40-hex pin with a semver comment',
  );
  assert.equal(
    rawUsesMatch[1],
    sharedPin,
    'render setup-node step must use the shared workflow pin',
  );
  assert.deepEqual(
    job.steps.map((step) => step.name),
    [
      'Check out the dispatched ref',
      'Set up Node.js',
      'Render the summary issue body',
    ],
  );
  assert.deepEqual(
    job.steps.map((step) => step.uses ?? null),
    [
      'actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1',
      `actions/setup-node@${sharedPin}`,
      null,
    ],
  );
  assert.deepEqual(stepNamed(job, 'Check out the dispatched ref').with, {
    'persist-credentials': 'false',
  });
  assert.deepEqual(stepNamed(job, 'Set up Node.js').with, {
    'node-version': '24.x',
  });
});

test('every gh call in the summary workflow is one issue list, one issue create, and one issue edit, and nothing else writes', () => {
  const scripts = ['render', 'write']
    .flatMap((name) =>
      sweepJob(name).steps.map((step) =>
        typeof step.run === 'string' ? step.run : '',
      ),
    )
    .join('\n');
  const calls = [...scripts.matchAll(/\bgh\s+([a-z-]+)(?:\s+([a-z-]+))?/g)].map(
    (match) => `${match[1]} ${match[2] ?? ''}`.trim(),
  );
  // Counted, not deduplicated: a second create or edit must fail this check.
  assert.deepEqual(calls.sort(), ['issue create', 'issue edit', 'issue list']);
  for (const forbidden of [
    /\bgit\s+(push|commit|tag|branch|checkout|switch|merge|rebase|reset|fetch|clean|stash|worktree|config)\b/,
    /\bcurl\b/,
    /\bwget\b/,
    /\bsecrets\./,
    /\bgh\s+api\b/,
  ]) {
    assert.doesNotMatch(scripts, forbidden);
  }
});

test('the render step runs a seven-day, 500-cap, issue-body sweep and hands its body on as one step output', () => {
  const run = String(
    stepNamed(sweepJob('render'), 'Render the summary issue body').run,
  );
  assert.match(run, /node scripts\/merged-pr-feedback-sweep\.mjs/);
  assert.match(run, /--days 7 \\/);
  assert.match(run, /--limit 500 \\/);
  assert.match(run, /--issue-body > "\$RUNNER_TEMP\/sweep-body\.md"/);
  assert.match(run, /--owner "\$\{GITHUB_REPOSITORY%%\/\*\}"/);
  assert.match(run, /--repo "\$\{GITHUB_REPOSITORY#\*\/\}"/);
  assert.match(run, /test -s "\$RUNNER_TEMP\/sweep-body\.md"/);
  assert.match(
    run,
    /echo "body_b64=\$\(base64 -w0 "\$RUNNER_TEMP\/sweep-body\.md"\)" >> "\$GITHUB_OUTPUT"/,
  );
});

test('the write step decodes the body, refuses a full, malformed, or duplicated listing, edits the one match, and creates only when none exists', () => {
  const run = String(
    stepNamed(sweepJob('write'), 'Create or update the summary issue').run,
  );
  assertLinesInOrder(run, [
    `printf '%s' "$BODY_B64" | base64 -d > "$RUNNER_TEMP/sweep-body.md"`,
    `test -s "$RUNNER_TEMP/sweep-body.md"`,
    `listing="$(gh issue list --repo "$GITHUB_REPOSITORY" --state open --limit 1000 --json number,title)"`,
    `length="$(printf '%s' "$listing" | jq 'length')"`,
    'case "$length" in',
    "''|*[!0-9]*)",
    `if [ "$length" -ge 1000 ]; then`,
    `found="$(printf '%s' "$listing" | jq -r --arg t "$SWEEP_ISSUE_TITLE" '[.[] | select(.title == $t) | .number] | sort | .[]')"`,
    `count="$(printf '%s' "$found" | grep -c . || true)"`,
    `if [ "$count" -gt 1 ]; then`,
    `elif [ "$count" -eq 1 ]; then`,
    `gh issue edit "$found" --repo "$GITHUB_REPOSITORY" --add-label status:blocked-by-human --body-file "$RUNNER_TEMP/sweep-body.md"`,
    `elif [ "$count" -eq 0 ]; then`,
    `gh issue create --repo "$GITHUB_REPOSITORY" --title "$SWEEP_ISSUE_TITLE" --label status:blocked-by-human --body-file "$RUNNER_TEMP/sweep-body.md"`,
  ]);
});

/** The label values the write step passes on its create and edit calls. */
function sweepWriteLabels(): string[] {
  const run = String(
    stepNamed(sweepJob('write'), 'Create or update the summary issue').run,
  );
  return [...run.matchAll(/--(?:add-)?label\s+(\S+)/g)].map(
    (match) => match[1] ?? '',
  );
}

function auditFindingResult(
  report: ReturnType<typeof auditAuthoredIssue>,
  id: string,
): string {
  const finding = report.findings.find((entry) => entry.id === id);
  assert.ok(finding, `expected a finding with id ${id}`);
  return `${finding.result}: ${finding.detail}`;
}

const AUTONOMY_CONTRACT_DOC = new URL(
  '../idd-template/docs/idd-autonomy-contract.md',
  import.meta.url,
);
const HELPER_SCRIPTS_DOC = new URL(
  '../idd-template/docs/idd-helper-scripts.md',
  import.meta.url,
);
const CONCEPT_OWNERSHIP_DOC = new URL(
  '../idd-template/docs/idd-concept-ownership.md',
  import.meta.url,
);

test('the weekly body passes the authoring score-footer audit with the label the write step applies (issue #4308)', () => {
  const body = renderWeeklySweepIssueBody(
    { prs: [], summary: { prCount: 3, ...NO_FLAGGED_SUMMARY } },
    {
      sinceDate: '2026-10-06',
      scanLimit: 500,
      enumeratedCount: 3,
      generatedOn: RUN_DATE,
    },
  );
  // The create call and the edit call must apply the same label, and it must
  // be the one the contract pairs with a score of 1.
  const labels = sweepWriteLabels();
  assert.equal(labels.length, 2);
  assert.equal(labels[0], labels[1]);
  const auditOptions = {
    shape: 'orphan' as const,
    labels,
    blockedByHumanLabelName: POLICY_DEFAULTS.labels.blockedByHumanLabelName,
  };
  const report = auditAuthoredIssue(body, auditOptions);
  for (const id of [
    'suitability-marker',
    'suitability-visible-line-agreement',
    'suitability-blocked-by-human',
  ]) {
    assert.match(auditFindingResult(report, id), /^pass:/, id);
  }

  // Control: without the visible line the audit must object.
  const withoutVisibleLine = body.replace(
    /_Autopilot suitability:[^_]*_\n\n/,
    '',
  );
  assert.notEqual(withoutVisibleLine, body, 'the control must change the body');
  assert.match(
    auditFindingResult(
      auditAuthoredIssue(withoutVisibleLine, auditOptions),
      'suitability-visible-line-agreement',
    ),
    /^fail:/,
  );

  // Control: without the label, a score of 1 breaks the pairing.
  assert.match(
    auditFindingResult(
      auditAuthoredIssue(body, { ...auditOptions, labels: [] }),
      'suitability-blocked-by-human',
    ),
    /^fail:/,
  );
});

test('the concept ownership matrix carries the report-issue exception in the label rows it conflicts with (issue #4308)', () => {
  const cellsOf = (line: string): string[] =>
    line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.replace(/\s+/g, ' ').trim());
  const rows = readFileSync(CONCEPT_OWNERSHIP_DOC, 'utf8').split('\n');
  const labels = rows.find((line) =>
    line.startsWith('| Status / blocker labels'),
  );
  const removal = rows.find((line) =>
    line.startsWith('| `status:blocked-by-human` label'),
  );
  assert.ok(labels, 'the status / blocker labels row exists');
  assert.ok(removal, 'the blocked-by-human removal row exists');
  // Creator and mutator of the labels row, and the actor of the removal row,
  // are separate cells: dropping the exception from any one must fail here.
  const [, creator, mutator] = cellsOf(labels);
  const [, , remover] = cellsOf(removal);
  for (const [name, cell] of [
    ['creator', creator],
    ['mutator', mutator],
    ['remover', remover],
  ] as const) {
    assert.match(
      cell ?? '',
      /report issue/,
      `${name} cell names the exception`,
    );
    assert.match(
      cell ?? '',
      /report-issue row|writer/,
      `${name} cell points at it`,
    );
  }
});

test('the footer comment in the sweep source names the floor and kill-switch conditions and the label guard (issue #4308)', () => {
  const source = readFileSync(
    new URL('../src/scripts/merged-pr-feedback-sweep.mts', import.meta.url),
    'utf8',
  );
  const end = source.indexOf('const WEEKLY_SWEEP_SUITABILITY_SCORE');
  assert.notEqual(end, -1);
  const lines = source.slice(0, end).trimEnd().split('\n');
  const block: string[] = [];
  for (
    let index = lines.length - 1;
    index >= 0 && lines[index]?.startsWith('//');
    index -= 1
  ) {
    block.unshift((lines[index] ?? '').replace(/^\/\/ ?/, ''));
  }
  const comment = block.join(' ').replace(/\s+/g, ' ');
  assert.ok(comment.length > 0, 'found the comment block above the constant');
  assert.match(comment, /`autopilotSuitability\.floor` is above 1/);
  assert.match(comment, /`autopilotSuitability\.enabled` is not `false`/);
  assert.match(comment, /blocked-by-human label/);
});

test('the autonomy contract has one report-issue row that states what the blocked-by-human label means (issue #4308)', () => {
  const rows = readFileSync(AUTONOMY_CONTRACT_DOC, 'utf8')
    .split('\n')
    .filter(
      (line) => line.startsWith('|') && /recurring report issue/.test(line),
    );
  assert.equal(rows.length, 1);
  const cells = (rows[0] ?? '')
    .split('|')
    .slice(1, -1)
    .map((cell) => cell.replace(/\s+/g, ' ').trim());
  assert.match(cells[0] ?? '', /blocked-by-human label/);
  // The row names the label the workflow applies, so a rename fails here.
  const [label] = sweepWriteLabels();
  assert.ok(label, 'the write step applies a label');
  assert.ok(
    (cells[0] ?? '').includes(`\`${label}\``),
    `the row names ${label}`,
  );
  assert.equal(cells[1], 'Reversible');
  const meaning = cells[2] ?? '';
  assert.match(meaning, /no human blocker/i);
  assert.match(meaning, /nothing to clear/);
  assert.match(meaning, /every mode/);
  assert.match(meaning, /`autopilotSuitability\.enabled` is not `false`/);
  assert.match(meaning, /`autopilotSuitability\.floor` is above 1/);
});

test('the helper docs describe the weekly footer and the label the write step applies (issue #4308)', () => {
  const docs = readFileSync(HELPER_SCRIPTS_DOC, 'utf8');
  const start = docs.indexOf('- **Weekly summary body**');
  assert.notEqual(start, -1);
  const end = docs.indexOf('\n- **', start + 1);
  const bullet = docs
    .slice(start, end === -1 ? undefined : end)
    .replace(/\s+/g, ' ');
  const [label] = sweepWriteLabels();
  assert.ok(label, 'the write step applies a label');
  assert.ok(bullet.includes(`\`${label}\``), `the bullet names ${label}`);
  assert.match(bullet, /ends with the score footer/);
  assert.match(bullet, /re-adds it on every edit/);
  assert.match(bullet, /`autopilotSuitability\.floor` is above 1/);
});

test('the cap follows the enumeration, not the pull requests that survived filtering', () => {
  const body = renderWeeklySweepIssueBody(
    { prs: [], summary: { prCount: 2, ...NO_FLAGGED_SUMMARY } },
    {
      sinceDate: '2026-10-06',
      scanLimit: 500,
      enumeratedCount: 500,
      generatedOn: RUN_DATE,
    },
  );
  assert.match(
    body,
    /The scan reached its limit of 500 pull requests, so some merges in the window may not have been checked\./,
  );
});

test('main passes the enumerated count, not the merged count, to the summary body', () => {
  const source = readFileSync(
    new URL('../src/scripts/merged-pr-feedback-sweep.mts', import.meta.url),
    'utf8',
  );
  assert.match(source, /enumeratedCount: targets\.length,/);
});

// #5449: verbatim bodies of the Dependabot labels note and of the CodeRabbit
// notices the sweep must keep counting. Fetched from the GitHub API on 2026-12-03.
// The CodeRabbit body is a verbatim copy, and it contains truncated words, so
// cspell is told to accept those fragments.
// cspell:ignore matc coun
const DEPENDABOT_LABELS_NOTE = `### Labels

The following labels could not be found: \`dependencies\`. Please create it before Dependabot can add it to a pull request.


Please fix the above issues or remove invalid values from \`dependabot.yml\`.`;

const CODERABBIT_REVIEW_SKIPPED_7254024670 = `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated comment: summarize by coderabbit.ai -->
<!-- This is an auto-generated comment: skip review by coderabbit.ai -->

> [!IMPORTANT]
> ## Review skipped
> 
> Bot user detected.
> 
> To trigger a single review, invoke the \`@coderabbitai review\` command.
> 
> <details>
> <summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog.svg" width="16" height="16" align="absmiddle" alt=""></picture> Run configuration</strong></summary>
> <dl>
> <dd>
> <br>
> 
> - **Source mode**: Auto
> - **Repository**: [kurone-kito/idd-skill](<https://github.com/kurone-kito/idd-skill>)
> - **Branch**: [main](<https://github.com/kurone-kito/idd-skill/tree/main>)
> - **File**: [.coderabbit.yaml](<https://github.com/kurone-kito/idd-skill/blob/212fa515bc4b2e78f22d38ff9e05c827d4ec794b/.coderabbit.yaml>)
> - **Commit**: [212fa51](<https://github.com/kurone-kito/idd-skill/commit/212fa515bc4b2e78f22d38ff9e05c827d4ec794b>)
> - **Layers**: Repository YAML
> - **Review profile**: CHILL
> - **Plan**: Advanced
> - **Run ID**: \`4af60729-f4f4-4275-9817-2a9587318d42\`
> 
> </dd>
> </dl>
> </details>
> 
> You can disable this status message by setting the \`reviews.review_status\` to \`false\` in the CodeRabbit configuration file.
> 
> Use the checkbox below for a quick retry:
> - [ ] <!-- {"checkboxId":"e9bb8d72-00e8-4f67-9cb2-caf3b22574fe"} --> Trigger review

<!-- end of auto-generated comment: skip review by coderabbit.ai -->

<!-- autopilot:start -->
- [ ] <!-- {"checkboxId":"2708ad07-9f24-4260-9c11-7dc76a49f2e3"} --> <strong title="Keep fixing CodeRabbit findings and required CI, and resolving merge conflicts">Autofix</strong> · Keep fixing CodeRabbit findings and required CI, and resolving merge conflicts
<!-- autopilot:end -->
> [!WARNING]
> Billing warning: we have not been able to collect payment for this subscription for more than 72 hours. Please update the payment method or pay any pending invoices in Billing to avoid service interruption.
<!-- tips_start -->



Thanks for using [CodeRabbit](https://coderabbit.ai?utm_source=oss&utm_medium=github&utm_campaign=kurone-kito/idd-skill&utm_content=5408)! It's free for OSS, and your support helps us grow. If you like it, consider giving us a shout-out.

<details>
<summary><strong>Share</strong></summary>
<dl>
<dd>
<br>

- [X](https://twitter.com/intent/tweet?text=I%20just%20used%20%40coderabbitai%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20the%20proprietary%20code.%20Check%20it%20out%3A&url=https%3A//coderabbit.ai)
- [Mastodon](https://mastodon.social/share?text=I%20just%20used%20%40coderabbitai%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20the%20proprietary%20code.%20Check%20it%20out%3A%20https%3A%2F%2Fcoderabbit.ai)
- [Reddit](https://www.reddit.com/submit?title=Great%20tool%20for%20code%20review%20-%20CodeRabbit&text=I%20just%20used%20CodeRabbit%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20proprietary%20code.%20Check%20it%20out%3A%20https%3A//coderabbit.ai)
- [LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fcoderabbit.ai&mini=true&title=Great%20tool%20for%20code%20review%20-%20CodeRabbit&summary=I%20just%20used%20CodeRabbit%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20proprietary%20code)

</dd>
</dl>
</details>

<!-- tips_end -->`;

const CODERABBIT_RATE_LIMIT_7165246628 = `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated comment: summarize by coderabbit.ai -->
<!-- review_stack_entry_start -->

<a href="https://app.coderabbit.ai/change-stack/kurone-kito/idd-skill/pull/5385?scope=ghh_OusAJGA4HG8ljoOV0wJvVx8NmnZIjc2DdjmxOu0xZWA&amp;cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change-dark.svg"><source media="(prefers-color-scheme: light)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change.svg" alt="Explain Change →" height="32"></picture></a>

<!-- review_stack_entry_end -->
<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->

> [!WARNING]
> ## Review limit reached
> 
> You've used all free OSS reviews for now. Wait for the free limit to reset to keep reviewing this public repository.
> 
> **Next included review available in 44 minutes.**
> 
> [Check out review usage here](https://app.coderabbit.ai/dashboard/review-capacity?orgId=b976cff0-cd60-11ee-b97f-e5c7061d793e).
> 
> <details>
> <summary><strong>View limit details</strong></summary>
> <dl>
> <dd>
> <br>
> 
> **Limit details:** You’ve used the included review currently available.
> 
> [Learn how review limits work](https://docs.coderabbit.ai/management/rate-limits).
> 
> **Review configuration:**
> 
> <details>
> <summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog.svg" width="16" height="16" align="absmiddle" alt=""></picture> Run configuration</strong></summary>
> <dl>
> <dd>
> <br>
> 
> - **Source mode**: Auto
> - **Repository**: [kurone-kito/idd-skill](<https://github.com/kurone-kito/idd-skill>)
> - **Branch**: [issue/5382-fix-critique-telemetry-end-hook](<https://github.com/kurone-kito/idd-skill/tree/issue%2F5382-fix-critique-telemetry-end-hook>)
> - **File**: [.coderabbit.yaml](<https://github.com/kurone-kito/idd-skill/blob/8c0e5760f578716c2969fe9cfbc1ef0aceb2ee59/.coderabbit.yaml>)
> - **Commit**: [8c0e576](<https://github.com/kurone-kito/idd-skill/commit/8c0e5760f578716c2969fe9cfbc1ef0aceb2ee59>)
> - **Layers**: Repository YAML
> - **Review profile**: CHILL
> - **Plan**: Advanced
> - **Run ID**: \`793275ea-d611-4865-aa55-f7b88046c457\`
> 
> </dd>
> </dl>
> </details>
> 
> <details>
> <summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/git-commit-horizontal-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/git-commit-horizontal.svg" width="16" height="16" align="absmiddle" alt=""></picture> Commits</strong></summary>
> <dl>
> <dd>
> <br>
> 
> Reviewing files that changed from the base of the PR and between 9e0523861233c5e655f0bbf80f7b7c18dd2663e5 and 8c0e5760f578716c2969fe9cfbc1ef0aceb2ee59.
> 
> </dd>
> </dl>
> </details>
> 
> <details>
> <summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/file-plus-corner-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/file-plus-corner.svg" width="16" height="16" align="absmiddle" alt=""></picture> Files selected for processing: 1</strong></summary>
> <dl>
> <dd>
> <br>
> 
> * \`tests/idd-critique-telemetry-hook.test.mts\`
> 
> </dd>
> </dl>
> </details>
> 
> </dd>
> </dl>
> </details>

<!-- end of auto-generated comment: rate limited by coderabbit.ai -->

<!-- walkthrough_start -->

<details>
<summary><strong>Walkthrough</strong></summary>
<dl>
<dd>
<br>

The win32 watchdog now handles taskkill startup failures by checking relay liveness, listing processes, and terminating relay descendants deepest-first before the relay. The process-list command is shared with the awaited-path collector. Tests cover fallback behavior, bounded waits, kill ordering, and preservation of unrelated processes.

**Changes: Win32 watchdog fallback**

|Layer / File(s)|Summary|
|:---|:---|
|**Shared process-list command** <br> \`scripts/idd-critique-telemetry-hook.mjs\`, \`src/scripts/idd-critique-telemetry-hook.mts\`|Both script variants export and use the shared PowerShell process-list command. The process-list and taskkill-start wait bounds remain 5,000 ms and 1,000 ms.|
|**Watchdog fallback workflow** <br> \`scripts/idd-critique-telemetry-hook.mjs\`, \`src/scripts/idd-critique-telemetry-hook.mts\`|If taskkill throws or emits an error, the watchdog checks relay liveness, lists processes, checks liveness again, and kills valid descendants deepest-first before the relay. A successful spawn event or no event within the start-wait bound counts as started.|
|**Fallback harness and validation** <br> \`tests/idd-critique-telemetry-hook.test.mts\`|Tests cover taskkill outcomes, liveness probes, listing failures and timeouts, kill failures, descendant ordering, and parity with the awaited path. Native-Windows coverage verifies that the relay and hook descendants end while a bystander remains running.|

<!-- change_assessment_start -->


**Estimated code review effort:** 4 (Complex) | ~45 minutes

<!-- change_assessment_commit:"9e0523861233c5e655f0bbf80f7b7c18dd2663e5" -->
<!-- change_assessment_priority:{"version":1,"urgency":"p2","manual":false} -->
**Change:** Bug fix · **Severity of issue fixed:** Medium
<!-- change_assessment_end -->

### Sequence Diagram(s)

\`\`\`mermaid
sequenceDiagram
  participant Win32Watchdog
  participant taskkill
  participant PowerShell
  participant ProcessProbe
  participant ProcessKill
  Win32Watchdog->>taskkill: Start tree kill
  taskkill-->>Win32Watchdog: Startup error
  Win32Watchdog->>ProcessProbe: Check relay liveness
  Win32Watchdog->>PowerShell: List processes with 5000 ms bound
  PowerShell-->>Win32Watchdog: Return process listing
  Win32Watchdog->>ProcessProbe: Check relay liveness again
  Win32Watchdog->>ProcessKill: Kill descendants deepest-first, then relay
\`\`\`

**Possibly related issues**

- Issue 5365: The issue’s working-directory decision names a win32 fallback that ends hook descendants as a criterion. This PR adds that fallback but does not change the working directory.
- Issue 5360: The roadmap requires that hook processes do not survive a timeout while the relay is alive. This PR implements the detached watchdog fallback for that criterion.

**Possibly related PRs**

- [kurone-kito/idd-skill#5376](https://github.com/kurone-kito/idd-skill/pull/5376): That PR adds the descendant-ending fallback to the awaited win32 path; this PR adds it to the detached watchdog path.

</dd>
</dl>
</details>

<!-- walkthrough_end -->
<details>
<summary><strong>Merge Risk:</strong> <strong><picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/risk-low-16.svg" width="16" height="16" align="absmiddle" alt=""></picture> Low</strong> · previous review <code>9e052</code></summary>
<dl>
<dd>
<br>

<!-- final_review_risk_start -->
<!-- final_review_risk_label
**Merge Risk:** **🔵 Low** · up to \`9e052\`
-->
<!-- final_review_risk_coverage:{"sourceCommitId":"9e0523861233c5e655f0bbf80f7b7c18dd2663e5","coveredCommitId":"9e0523861233c5e655f0bbf80f7b7c18dd2663e5","kind":"reviewed"} -->

The Windows watchdog gains a fallback for when taskkill cannot start. That fallback only runs in a rare failure case. In that case, PID reuse could occasionally end an unrelated process, or a process listing could outlive its intended timeout. A parity test could also fail rarely by coincidence. These are bounded edge cases, and the change is safe to merge if the owners are aware of them.
<!-- final_review_risk_end -->

</dd>
</dl>
</details>
<!-- pre_merge_checks_walkthrough_start -->

<details>
<summary><strong>Pre-merge checks: <sup><picture><img src="https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-counter-passed-14-v2.svg" width="14" height="14" align="middle" alt="Passed" title="Passed"></picture></sup> 4</strong></summary>
<dl>
<dd>
<br>

|         Check name         |                                             Status                                             | Explanation                                                                                                                                                                                               |
| :------------------------ | :--------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|         Title check        | ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg) | The title "fix(critique-telemetry): end hook descendants in the win32 watchdog" names the main change. The changeset adds a fallback to the Windows watchdog that ends the relay's descendants when the … |
|      Description check     | ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg) | The description follows the template's main sections: Summary, Linked issue (Closes \`#5382\`), Follow-up issues, Background / rationale, IDD impact, Verification, and Safety. It explains the problem, the… |
|     Linked Issues check    | ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg) | Directly linked issue \`#5382\` is open and active, so its coding requirements apply. The PR summary and the head file src/scripts/idd-critique-telemetry-hook.mts (read in part) show these changes: (1) Wh… |
| Out of Scope Changes check | ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg) | The PR changes three files: scripts/idd-critique-telemetry-hook.mjs (the generated copy), src/scripts/idd-critique-telemetry-hook.mts (the source), and tests/idd-critique-telemetry-hook.test.mts. The … |

<details>
<summary><strong>Full details: Title check</strong></summary>
<dl>
<dd>
<br>

**Explanation**

The title "fix(critique-telemetry): end hook descendants in the win32 watchdog" names the main change. The changeset adds a fallback to the Windows watchdog that ends the relay's descendants when the taskkill tree kill cannot start. The title is specific and follows a conventional commit style. It is 67 characters, within a reasonable length.

</dd>
</dl>
</details>

<details>
<summary><strong>Full details: Description check</strong></summary>
<dl>
<dd>
<br>

**Explanation**

The description follows the template's main sections: Summary, Linked issue (Closes \`#5382\`), Follow-up issues, Background / rationale, IDD impact, Verification, and Safety. It explains the problem, the fallback behavior, and the test approach. It records verification outcomes, mutation checks, and known limits. Some template items remain unchecked, such as the pnpm run check box, but the author explains why. The Background and IDD impact sections are filled in. The description is mostly complete.

</dd>
</dl>
</details>

<details>
<summary><strong>Full details: Linked Issues check</strong></summary>
<dl>
<dd>
<br>

**Explanation**

Directly linked issue \`#5382\` is open and active, so its coding requirements apply. The PR summary and the head file src/scripts/idd-critique-telemetry-hook.mts (read in part) show these changes: (1) When the watchdog's taskkill tree kill fails to start, the watchdog probes relay liveness, runs one bounded listing (WIN32_PROCESS_LIST_TIMEOUT_MS, 5 s), probes the relay again, then ends descendants deepest first with parent checks, and ends the relay last. (2) The taskkill start path keeps its arguments and its 1 s start wait (WIN32_TASKKILL_START_WAIT_MS) and does not list processes. (3) The PowerShell listing is one exported constant, WIN32_PROCESS_LIST_COMMAND, used by both the watchdog and collectWin32RelayDescendants. (4) The watchdog stays an inline string constant, and the POSIX path and awaited path are not changed by the summary. (5) Doc comments are updated. (6) tests/idd-critique-telemetry-hook.test.mts adds harness tests for fallback ordering, failure modes, and cleanup, plus a Windows real-process test. The author reports 78 of 79 tests pass, with 1 POSIX-only skip. Residual uncertainty: the full watchdog script body and the test bodies were not read in full, because the diff read was unavailable and the file read was truncated. The real-process test has not run on windows-latest CI. Neither gap contradicts the requirements.

</dd>
</dl>
</details>

<details>
<summary><strong>Full details: Out of Scope Changes check</strong></summary>
<dl>
<dd>
<br>

**Explanation**

The PR changes three files: scripts/idd-critique-telemetry-hook.mjs (the generated copy), src/scripts/idd-critique-telemetry-hook.mts (the source), and tests/idd-critique-telemetry-hook.test.mts. The issue names these three as candidate files, and the PR adds no other files per the summary. Every change maps to the fallback objective of \`#5382\`: the watchdog fallback, the shared listing constant, the comments and documentation, and the supporting tests. The known limits are stated and do not add scope. No unrelated change is identified in the evidence available.

</dd>
</dl>
</details>

</dd>
</dl>
</details>

<!-- pre_merge_checks_walkthrough_end -->
<!-- finishing_touch_checkbox_start -->

<details>
<summary><strong>Finishing Touches</strong></summary>
<dl>
<dd>
<br>

<details open>
<summary><strong>Generate unit tests (beta)</strong></summary>
<dl>
<dd>
<br>

- [ ] <!-- {"checkboxId": "6ba7b810-9dad-11d1-80b4-00c04fd430c8", "radioGroupId": "utg-output-choice-group-unknown_comment_id"} --> Commit to this branch
- [ ] <!-- {"checkboxId": "f47ac10b-58cc-4372-a567-0e02b2c3d479", "radioGroupId": "utg-output-choice-group-unknown_comment_id"} --> Create a new PR

</dd>
</dl>
</details>

</dd>
</dl>
</details>

<!-- finishing_touch_checkbox_end -->

<!-- autopilot:start -->
- [ ] <!-- {"checkboxId":"2708ad07-9f24-4260-9c11-7dc76a49f2e3"} --> <strong title="Keep fixing CodeRabbit findings and required CI, and resolving merge conflicts">Autofix</strong> · Keep fixing CodeRabbit findings and required CI, and resolving merge conflicts
<!-- autopilot:end -->
> [!WARNING]
> Billing warning: we have not been able to collect payment for this subscription for more than 72 hours. Please update the payment method or pay any pending invoices in Billing to avoid service interruption.
<!-- tips_start -->



Thanks for using [CodeRabbit](https://coderabbit.ai?utm_source=oss&utm_medium=github&utm_campaign=kurone-kito/idd-skill&utm_content=5385)! It's free for OSS, and your support helps us grow. If you like it, consider giving us a shout-out.

<details>
<summary><strong>Share</strong></summary>
<dl>
<dd>
<br>

- [X](https://twitter.com/intent/tweet?text=I%20just%20used%20%40coderabbitai%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20the%20proprietary%20code.%20Check%20it%20out%3A&url=https%3A//coderabbit.ai)
- [Mastodon](https://mastodon.social/share?text=I%20just%20used%20%40coderabbitai%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20the%20proprietary%20code.%20Check%20it%20out%3A%20https%3A%2F%2Fcoderabbit.ai)
- [Reddit](https://www.reddit.com/submit?title=Great%20tool%20for%20code%20review%20-%20CodeRabbit&text=I%20just%20used%20CodeRabbit%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20proprietary%20code.%20Check%20it%20out%3A%20https%3A//coderabbit.ai)
- [LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fcoderabbit.ai&mini=true&title=Great%20tool%20for%20code%20review%20-%20CodeRabbit&summary=I%20just%20used%20CodeRabbit%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20proprietary%20code)

</dd>
</dl>
</details>

<!-- tips_end -->`;

const CODERABBIT_RATE_LIMIT_7095360769 = `<!-- coderabbit-ai-generated:v1 -->

<!-- This is an auto-generated comment: summarize by coderabbit.ai -->
<!-- review_stack_entry_start -->

<a href="https://app.coderabbit.ai/change-stack/kurone-kito/idd-skill/pull/5353?scope=ghh_OusAJGA4HG8ljoOV0wJvVx8NmnZIjc2DdjmxOu0xZWA&amp;cs_source=review_comment"><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change-dark.svg"><source media="(prefers-color-scheme: light)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-stack-buttons-v1/explain-change.svg" alt="Explain Change →" height="32"></picture></a>

<!-- review_stack_entry_end -->
<!-- This is an auto-generated comment: rate limited by coderabbit.ai -->

> [!WARNING]
> ## Review limit reached
> 
> You've used all free OSS reviews for now. Wait for the free limit to reset to keep reviewing this public repository.
> 
> **Next included review available in 45 minutes.**
> 
> [Check out review usage here](https://app.coderabbit.ai/dashboard/review-capacity?orgId=b976cff0-cd60-11ee-b97f-e5c7061d793e).
> 
> <details>
> <summary><strong>View limit details</strong></summary>
> <dl>
> <dd>
> <br>
> 
> **Limit details:** You’ve used the included review currently available.
> 
> [Learn how review limits work](https://docs.coderabbit.ai/management/rate-limits).
> 
> **Review configuration:**
> 
> <details>
> <summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog.svg" width="16" height="16" align="absmiddle" alt=""></picture> Run configuration</strong></summary>
> <dl>
> <dd>
> <br>
> 
> - **Source mode**: Auto
> - **Repository**: [kurone-kito/idd-skill](<https://github.com/kurone-kito/idd-skill>)
> - **Branch**: [issue/5352-test-discover-check-roadmap-graph](<https://github.com/kurone-kito/idd-skill/tree/issue%2F5352-test-discover-check-roadmap-graph>)
> - **File**: [.coderabbit.yaml](<https://github.com/kurone-kito/idd-skill/blob/2b931a996ca342b1b14a95eda899224525946058/.coderabbit.yaml>)
> - **Commit**: [2b931a9](<https://github.com/kurone-kito/idd-skill/commit/2b931a996ca342b1b14a95eda899224525946058>)
> - **Layers**: Repository YAML
> - **Review profile**: CHILL
> - **Plan**: Advanced
> - **Run ID**: \`eeb3392a-c283-4f92-8dcb-2e9ea32e706b\`
> 
> </dd>
> </dl>
> </details>
> 
> <details>
> <summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/git-commit-horizontal-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/git-commit-horizontal.svg" width="16" height="16" align="absmiddle" alt=""></picture> Commits</strong></summary>
> <dl>
> <dd>
> <br>
> 
> Reviewing files that changed from the base of the PR and between 7d79073860a7f0c330f739f5e86079e72eae4f29 and 2b931a996ca342b1b14a95eda899224525946058.
> 
> </dd>
> </dl>
> </details>
> 
> <details>
> <summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/file-plus-corner-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/file-plus-corner.svg" width="16" height="16" align="absmiddle" alt=""></picture> Files selected for processing: 1</strong></summary>
> <dl>
> <dd>
> <br>
> 
> * \`tests/discover-roadmap-graph.test.mts\`
> 
> </dd>
> </dl>
> </details>
> 
> </dd>
> </dl>
> </details>

<!-- end of auto-generated comment: rate limited by coderabbit.ai -->

<!-- recent_review_status_start -->

No actionable comments were generated in the recent review.

<!-- recent_review_status_end -->
<!-- walkthrough_start -->

<details>
<summary><strong>Walkthrough</strong></summary>
<dl>
<dd>
<br>

The keyword-reference extractor now accepts an optional work counter object. Scaling tests use its five counters to compare work across input sizes instead of measuring CPU time.

**Changes: Keyword-reference scaling**

|Layer / File(s)|Summary|
|:---|:---|
|**Add optional work counters** <br> \`src/scripts/discover-roadmap-graph.mts\`, \`scripts/discover-roadmap-graph.mjs\`|The extractor and its negation helper count keyword matches, token steps, scanned segments, negation-window characters, and closing-declaration characters when a counter object is supplied.|
|**Assert scaling with counted work** <br> \`tests/discover-roadmap-graph.test.mts\`|The tests replace CPU-time sampling with work-count comparisons. They check expected reference counts and assert that the larger input's total counted work is less than 3.0 times the smaller input's.|

<!-- change_assessment_start -->


**Estimated code review effort:** 2 (Simple) | ~10 minutes

<!-- change_assessment_commit:"7d79073860a7f0c330f739f5e86079e72eae4f29" -->
<!-- change_assessment_priority:{"version":1,"urgency":"p3","manual":false} -->
**Change:** Other
<!-- change_assessment_end -->

**Possibly related issues**

- \`kurone-kito/idd-skill#5332\`: The issue describes replacing the CPU-time ratio assertion with a deterministic work-count check, which this change implements.

</dd>
</dl>
</details>

<!-- walkthrough_end -->
<details>
<summary><strong>Merge Risk:</strong> <strong><picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/risk-unassessed-16.svg" width="16" height="16" align="absmiddle" alt=""></picture> Minimal</strong> · previous review <code>7d790</code></summary>
<dl>
<dd>
<br>

<!-- final_review_risk_start -->
<!-- final_review_risk_label
**Merge Risk:** **⚪ Minimal** · up to \`7d790\`
-->
<!-- final_review_risk_coverage:{"sourceCommitId":"7d79073860a7f0c330f739f5e86079e72eae4f29","coveredCommitId":"7d79073860a7f0c330f739f5e86079e72eae4f29","kind":"reviewed"} -->

This change replaces timing-based scaling tests with deterministic work-count checks, so a loaded host should no longer cause spurious failures. Extraction results are unchanged when the optional counter object is omitted. No actionable merge risk remains.
<!-- final_review_risk_end -->

</dd>
</dl>
</details>
<!-- pre_merge_checks_walkthrough_start -->

<details>
<summary><strong>Pre-merge checks: <sup><picture><img src="https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-counter-passed-14-v2.svg" width="14" height="14" align="middle" alt="Passed" title="Passed"></picture></sup> 4</strong></summary>
<dl>
<dd>
<br>

|         Check name         |                                             Status                                             | Explanation                                                                                                                                                                                               |
| :------------------------ | :--------------------------------------------------------------------------------------------: | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|         Title check        | ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg) | The title names the test change: it replaces CPU-time scaling checks with work-count checks for roadmap-graph scaling. The changeset matches this. The title is specific and concise, and it reads as a … |
|      Description check     | ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg) | The description covers the problem, the change, verification, and risk, and links issue \`#5352\`. It does not follow the repository template. The IDD impact section, the Follow-up issues section, and the… |
|     Linked Issues check    | ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg) | Issue \`#5352\` requirements are implemented at the reviewed head. (1) \`extractKeywordReferences\` in \`src/scripts/discover-roadmap-graph.mts\` accepts an optional \`work\` option with the five counters \`matc… |
| Out of Scope Changes check | ![Passed](https://storage.googleapis.com/coderabbit_public_assets/pre-merge-checks-passed.svg) | Every changed hunk in the reviewed source and test diffs maps to \`#5352\`. The source changes add the optional \`work\` option and its guarded increments. The test changes replace CPU-timing with work-coun… |

<details>
<summary><strong>Full details: Title check</strong></summary>
<dl>
<dd>
<br>

**Explanation**

The title names the test change: it replaces CPU-time scaling checks with work-count checks for roadmap-graph scaling. The changeset matches this. The title is specific and concise, and it reads as a conventional commit.

</dd>
</dl>
</details>

<details>
<summary><strong>Full details: Description check</strong></summary>
<dl>
<dd>
<br>

**Explanation**

The description covers the problem, the change, verification, and risk, and links issue \`#5352\`. It does not follow the repository template. The IDD impact section, the Follow-up issues section, and the Safety checklist are missing. The Verification section lists commands but does not mark the template checkbox. The Linked issue line uses 'Closes \`#5352\`', which matches the template. The description is mostly complete, so the check passes, but the missing template sections should be added.

</dd>
</dl>
</details>

<details>
<summary><strong>Full details: Linked Issues check</strong></summary>
<dl>
<dd>
<br>

**Explanation**

Issue \`#5352\` requirements are implemented at the reviewed head. (1) \`extractKeywordReferences\` in \`src/scripts/discover-roadmap-graph.mts\` accepts an optional \`work\` option with the five counters \`matches\`, \`tokenSteps\`, \`segmentChars\`, \`negationChars\`, and \`closingChars\`. Every counter update is guarded by \`if (work)\`, so callers that omit \`work\` are unaffected. (2) \`negationChars\` is incremented in \`isNegatedKeywordMatch\` after the whitespace short-circuit and before the slice, as the issue requires. (3) No export is added; the diff changes only the function signature and an internal helper parameter. (4) In \`tests/discover-roadmap-graph.test.mts\`, \`assertKeywordReferenceScaling\` sums the five counters per size, asserts a ratio below 3.0, and reports each kind for both sizes. The \`process.cpuUsage\` calls and \`iterationsPerSample\` options are removed. The three call sites keep their sizes (10000/20000, 4000/8000 twice). The reference-count assertion is kept. Not verified in this review: the regenerated \`scripts/discover-roadmap-graph.mjs\`, \`pnpm run build:check\`, Biome, and the test runs. The PR description reports these, but I did not re-execute them or inspect the generated file.

</dd>
</dl>
</details>

<details>
<summary><strong>Full details: Out of Scope Changes check</strong></summary>
<dl>
<dd>
<br>

**Explanation**

Every changed hunk in the reviewed source and test diffs maps to \`#5352\`. The source changes add the optional \`work\` option and its guarded increments. The test changes replace CPU-timing with work-count assertions. The generated \`scripts/discover-roadmap-graph.mjs\` is listed as a candidate file in \`#5352\` and is described as regenerated output. No unrelated behavior change was found in the inspected diffs. The generated \`.mjs\` file was not inspected directly, so its match to the source is an unverified assumption, not a finding.

</dd>
</dl>
</details>

</dd>
</dl>
</details>

<!-- pre_merge_checks_walkthrough_end -->
<!-- finishing_touch_checkbox_start -->

<details>
<summary><strong>Finishing Touches</strong></summary>
<dl>
<dd>
<br>

<details open>
<summary><strong>Generate unit tests (beta)</strong></summary>
<dl>
<dd>
<br>

- [ ] <!-- {"checkboxId": "6ba7b810-9dad-11d1-80b4-00c04fd430c8", "radioGroupId": "utg-output-choice-group-unknown_comment_id"} --> Commit to this branch
- [ ] <!-- {"checkboxId": "f47ac10b-58cc-4372-a567-0e02b2c3d479", "radioGroupId": "utg-output-choice-group-unknown_comment_id"} --> Create a new PR

</dd>
</dl>
</details>

</dd>
</dl>
</details>

<!-- finishing_touch_checkbox_end -->

<!-- autopilot:start -->
- [ ] <!-- {"checkboxId":"2708ad07-9f24-4260-9c11-7dc76a49f2e3"} --> <strong title="Keep fixing CodeRabbit findings and required CI, and resolving merge conflicts">Autofix</strong> · Keep fixing CodeRabbit findings and required CI, and resolving merge conflicts
<!-- autopilot:end -->
> [!WARNING]
> Billing warning: we have not been able to collect payment for this subscription for more than 72 hours. Please update the payment method or pay any pending invoices in Billing to avoid service interruption.
<!-- tips_start -->



Thanks for using [CodeRabbit](https://coderabbit.ai?utm_source=oss&utm_medium=github&utm_campaign=kurone-kito/idd-skill&utm_content=5353)! It's free for OSS, and your support helps us grow. If you like it, consider giving us a shout-out.

<details>
<summary><strong>Share</strong></summary>
<dl>
<dd>
<br>

- [X](https://twitter.com/intent/tweet?text=I%20just%20used%20%40coderabbitai%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20the%20proprietary%20code.%20Check%20it%20out%3A&url=https%3A//coderabbit.ai)
- [Mastodon](https://mastodon.social/share?text=I%20just%20used%20%40coderabbitai%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20the%20proprietary%20code.%20Check%20it%20out%3A%20https%3A%2F%2Fcoderabbit.ai)
- [Reddit](https://www.reddit.com/submit?title=Great%20tool%20for%20code%20review%20-%20CodeRabbit&text=I%20just%20used%20CodeRabbit%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20proprietary%20code.%20Check%20it%20out%3A%20https%3A//coderabbit.ai)
- [LinkedIn](https://www.linkedin.com/sharing/share-offsite/?url=https%3A%2F%2Fcoderabbit.ai&mini=true&title=Great%20tool%20for%20code%20review%20-%20CodeRabbit&summary=I%20just%20used%20CodeRabbit%20for%20my%20code%20review%2C%20and%20it%27s%20fantastic%21%20It%27s%20free%20for%20OSS%20and%20offers%20a%20free%20trial%20for%20proprietary%20code)

</dd>
</dl>
</details>

<!-- tips_end -->
<!-- recent_review_start -->

<h6>
<details>
<summary><strong><picture><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/info.svg" width="12" height="12" align="absmiddle" alt=""></picture> Recent review info</strong></summary>
<dl>
<dd>
<br>

<!-- review_info_content -->
<details>
<summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/cog.svg" width="16" height="16" align="absmiddle" alt=""></picture> Run configuration</strong></summary>
<dl>
<dd>
<br>

- **Source mode**: Auto
- **Repository**: [kurone-kito/idd-skill](<https://github.com/kurone-kito/idd-skill>)
- **Branch**: [issue/5352-test-discover-check-roadmap-graph](<https://github.com/kurone-kito/idd-skill/tree/issue%2F5352-test-discover-check-roadmap-graph>)
- **File**: [.coderabbit.yaml](<https://github.com/kurone-kito/idd-skill/blob/7d79073860a7f0c330f739f5e86079e72eae4f29/.coderabbit.yaml>)
- **Commit**: [7d79073](<https://github.com/kurone-kito/idd-skill/commit/7d79073860a7f0c330f739f5e86079e72eae4f29>)
- **Layers**: Repository YAML
- **Review profile**: CHILL
- **Plan**: Advanced
- **Run ID**: \`6e205715-b5e2-46e3-a070-f47a6dff0dd0\`

</dd>
</dl>
</details>

<details>
<summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/git-commit-horizontal-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/git-commit-horizontal.svg" width="16" height="16" align="absmiddle" alt=""></picture> Commits</strong></summary>
<dl>
<dd>
<br>

Reviewing files that changed from the base of the PR and between 7ecfabb7039fe25e32468be128cad11f2310b4f8 and 7d79073860a7f0c330f739f5e86079e72eae4f29.

</dd>
</dl>
</details>

<details>
<summary><strong><picture><source media="(prefers-color-scheme: dark)" srcset="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/file-plus-corner-dark.svg"><img src="https://storage.googleapis.com/coderabbit_public_assets/review-comment-icons-v1/file-plus-corner.svg" width="16" height="16" align="absmiddle" alt=""></picture> Files selected for processing: 3</strong></summary>
<dl>
<dd>
<br>

* \`scripts/discover-roadmap-graph.mjs\`
* \`src/scripts/discover-roadmap-graph.mts\`
* \`tests/discover-roadmap-graph.test.mts\`

</dd>
</dl>
</details>

**Included review availability:** This review used your included allowance. Your plan provides up to 1 included review per hour; 0 remain after this review.

</dd>
</dl>
</details>
</h6>

<!-- recent_review_end -->`;

// #5449: the Dependabot labels note carries no finding, so the sweep does not
// count it. The CodeRabbit notices on the same PRs stay counted.
test('#5449: the Dependabot labels note is not counted', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 5408,
        comments: [
          {
            id: 7254023828,
            body: DEPENDABOT_LABELS_NOTE,
            createdAt: '2026-11-29T09:49:40Z',
            updatedAt: '2026-11-29T09:49:40Z',
            author: { login: 'dependabot[bot]' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 0);
});

test('#5449: the labels note with one extra sentence is still counted', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 5408,
        comments: [
          {
            id: 7254023828,
            body: `${DEPENDABOT_LABELS_NOTE} An extra sentence.`,
            createdAt: '2026-11-29T09:49:40Z',
            updatedAt: '2026-11-29T09:49:40Z',
            author: { login: 'dependabot[bot]' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#5449: the labels note from the bare dependabot login is not counted', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 5408,
        comments: [
          {
            id: 7254023828,
            body: DEPENDABOT_LABELS_NOTE,
            createdAt: '2026-11-29T09:49:40Z',
            updatedAt: '2026-11-29T09:49:40Z',
            author: { login: 'dependabot' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 0);
});

test('#5449: the CodeRabbit "Review skipped" notice on PR 5408 is still counted', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 5408,
        comments: [
          {
            id: 7254024670,
            body: CODERABBIT_REVIEW_SKIPPED_7254024670,
            createdAt: '2026-11-29T09:49:44Z',
            updatedAt: '2026-11-29T09:49:44Z',
            author: { login: 'coderabbitai[bot]' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#5449: the CodeRabbit "Review limit reached" notice on PR 5385 is still counted', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 5385,
        comments: [
          {
            id: 7165246628,
            body: CODERABBIT_RATE_LIMIT_7165246628,
            createdAt: '2026-11-25T14:25:06Z',
            updatedAt: '2026-11-25T14:55:56Z',
            author: { login: 'coderabbitai[bot]' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});

test('#5449: the CodeRabbit "Review limit reached" notice on PR 5353 is still counted', () => {
  const result = buildMergedPrFeedbackSweep(
    [
      {
        number: 5353,
        comments: [
          {
            id: 7095360769,
            body: CODERABBIT_RATE_LIMIT_7095360769,
            createdAt: '2026-11-23T08:21:51Z',
            updatedAt: '2026-11-23T08:51:29Z',
            author: { login: 'coderabbitai[bot]' },
          },
        ],
      },
    ],
    OPTIONS,
  );
  assert.equal(result.prs.length, 1);
  assert.equal(result.prs[0].unaddressedComments.length, 1);
});
