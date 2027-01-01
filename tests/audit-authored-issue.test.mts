import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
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
  auditAuthoredIssue,
  EFFORT_CANDIDATE_FILE_LIMITS,
  parseAutoDecisionLinkMarker,
  parseAutoDecisionNoteMarker,
  parseAutoDecisionRecordMarker,
  parseAutoDecisionVoidMarker,
  parseConfirmationSubjectLine,
  readCleanupEvidenceFile,
} from '../src/scripts/audit-authored-issue.mts';
import {
  DEFER_SOURCE_VALUES,
  extractBlockedByRoadmapMarkers,
} from '../src/scripts/discover-readiness-check.mts';
import { markdownItAvailable } from '../src/scripts/markdown-structure.mts';
import {
  renderAuthoringOwnerMarker,
  renderAuthoringPublicationIntentMarker,
} from '../src/scripts/marker-helpers.mts';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const CLI_PATH = join(REPO_ROOT, 'scripts/audit-authored-issue.mjs');
const BIN_PATH = join(REPO_ROOT, 'bin/idd-audit-authored-issue.mjs');

test('defer-source-marker accepts both defined values and stays independent of --expect-bucket (#3778)', () => {
  const findingFor = (
    body: string,
    expectedAuthoringBucket?: 'needs-decision',
    labels: string[] = [],
    expectedOriginIssueNumber?: number,
  ) =>
    auditAuthoredIssue(body, {
      shape: 'orphan',
      markerPrefix: 'idd-skill',
      labels,
      expectedAuthoringBucket,
      expectedOriginIssueNumber,
    }).findings.find((finding) => finding.id === 'defer-source-marker');

  for (const value of DEFER_SOURCE_VALUES) {
    const needsDecision = value === 'review-needs-decision';
    const body = [
      orphanBody(),
      `<!-- idd-skill-authoring-defer-source: ${value} -->`,
      'Refs #123',
      ...(needsDecision
        ? ['<!-- idd-skill-authoring-bucket: needs-decision -->']
        : []),
    ].join('\n\n');
    const labels = needsDecision
      ? ['status:authoring', 'status:needs-decision']
      : [];
    assert.equal(
      findingFor(
        body,
        needsDecision ? 'needs-decision' : undefined,
        labels,
        needsDecision ? 123 : undefined,
      )?.result,
      'pass',
      value,
    );
    if (needsDecision) {
      assert.equal(findingFor(body, undefined, labels, 123)?.result, 'pass');
    }
  }

  assert.equal(findingFor(orphanBody())?.result, 'pass');
  assert.equal(
    findingFor(
      `~~~markdown\n<!-- idd-skill-authoring-defer-source: review-needs-decision -->\n~~~`,
    )?.result,
    'pass',
  );
  assert.equal(
    findingFor(
      '`<!-- idd-skill-authoring-defer-source: review-needs-decision -->`',
    )?.result,
    'pass',
  );
});

test('defer-source-marker rejects malformed values, prefixes, Refs lines, and bucket mismatches under --expect-bucket (#3778)', () => {
  const labels = ['status:authoring', 'status:needs-decision'];
  const findingFor = (body: string) =>
    auditAuthoredIssue(body, {
      shape: 'orphan',
      markerPrefix: 'idd-skill',
      labels,
      expectedAuthoringBucket: 'needs-decision',
    }).findings.find((finding) => finding.id === 'defer-source-marker');
  const marker =
    '<!-- idd-skill-authoring-defer-source: review-needs-decision -->';
  const bucket = '<!-- idd-skill-authoring-bucket: needs-decision -->';
  const withBody = (...lines: string[]) =>
    [orphanBody(), ...lines].join('\n\n');

  for (const body of [
    withBody(
      '<!-- idd-skill-authoring-defer-source: review-needs-decision-extra -->',
      bucket,
      'Refs #123',
    ),
    withBody(
      '<!-- other-authoring-defer-source: review-needs-decision -->',
      bucket,
      'Refs #123',
    ),
    withBody(
      '<!-- idd-skill-authoring-defer-source: review-needs-decision extra -->',
      bucket,
      'Refs #123',
    ),
    withBody(
      marker,
      '<!-- idd-skill-authoring-defer-source: review-fix-loop-cutoff -->',
      bucket,
      'Refs #123',
    ),
    withBody(marker, bucket, 'Refs #123', 'Refs #124'),
    withBody(marker, bucket, 'Refs #123', '> Refs #124'),
    withBody(
      marker,
      '<!-- idd-skill-authoring-bucket: blocked-by-human -->',
      'Refs #123',
    ),
    withBody(marker, bucket),
  ]) {
    assert.equal(findingFor(body)?.result, 'fail', body);
  }
});

test('review-needs-decision requires the configured authoring label and exact expected origin (#3778)', () => {
  const body = [
    orphanBody(),
    '<!-- idd-skill-authoring-defer-source: review-needs-decision -->',
    '<!-- idd-skill-authoring-bucket: needs-decision -->',
    'Refs #123',
  ].join('\n\n');
  const findingFor = (options: {
    labels?: string[];
    authoringLabelName?: string;
    needsDecisionLabelName?: string;
    expectedOriginIssueNumber?: number;
  }) =>
    auditAuthoredIssue(body, {
      shape: 'orphan',
      markerPrefix: 'idd-skill',
      needsDecisionLabelName: 'status:needs-decision',
      ...options,
    }).findings.find((finding) => finding.id === 'defer-source-marker');

  assert.equal(
    findingFor({
      labels: ['status:authoring', 'status:needs-decision'],
      expectedOriginIssueNumber: 123,
    })?.result,
    'pass',
  );
  assert.equal(
    findingFor({
      labels: ['status:needs-decision'],
      expectedOriginIssueNumber: 123,
    })?.result,
    'fail',
  );
  assert.equal(
    findingFor({
      labels: ['status:authoring', 'status:needs-decision'],
    })?.result,
    'fail',
  );
  assert.equal(
    findingFor({
      labels: ['status:authoring', 'status:needs-decision'],
      expectedOriginIssueNumber: 124,
    })?.result,
    'fail',
  );
  assert.equal(
    findingFor({
      labels: ['workflow:authoring', 'status:needs-decision'],
      authoringLabelName: 'workflow:authoring',
      expectedOriginIssueNumber: 123,
    })?.result,
    'pass',
  );
  assert.equal(
    findingFor({
      labels: ['status:needs-decision'],
      authoringLabelName: 'status:needs-decision',
      expectedOriginIssueNumber: 123,
    })?.result,
    'fail',
  );
  assert.equal(
    findingFor({
      labels: ['status:needs-decision'],
      authoringLabelName: 'STATUS:NEEDS-DECISION',
      expectedOriginIssueNumber: 123,
    })?.result,
    'fail',
  );
});

test('draft-patterns review-needs-decision example passes the compiled gate only with both hold and decision labels (#3778)', () => {
  const patterns = readFileSync(
    join(REPO_ROOT, 'skills/issue-authoring/references/draft-patterns.md'),
    'utf8',
  );
  const match =
    /## Review-needs-decision follow-up example[\s\S]*?```markdown\n([\s\S]*?)```/u.exec(
      patterns,
    );
  assert.ok(
    match,
    'the review-needs-decision example is a fenced Markdown body',
  );
  const body = match[1];
  for (const heading of [
    '## Background',
    '## Decision needed',
    '## Options',
    '## Open questions',
    '## Candidate files',
  ]) {
    assert.match(body, new RegExp(`^${heading}$`, 'm'));
  }

  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-defer-source-example-'));
  try {
    const bodyPath = join(tempRoot, 'issue.md');
    writeFileSync(bodyPath, body);
    const baseArgs = [
      '--shape',
      'orphan',
      '--expect-bucket',
      'needs-decision',
      '--marker-prefix',
      'idd-skill',
      '--current-repo',
      'kurone-kito/idd-skill',
      '--origin-issue',
      '123',
      '--title',
      'Defer a review decision',
      '--body-file',
      bodyPath,
      '--label',
      'status:authoring',
      '--label',
      'status:needs-decision',
    ];
    const withBothLabels = runCli(baseArgs);
    assert.equal(withBothLabels.passed, true);
    assert.equal(
      withBothLabels.findings.find(
        (finding) => finding.id === 'defer-source-marker',
      )?.result,
      'pass',
    );

    const withoutDecisionLabel = runCli(baseArgs.slice(0, -2));
    assert.equal(withoutDecisionLabel.passed, false);
    assert.equal(
      withoutDecisionLabel.findings.find(
        (finding) => finding.id === 'authoring-bucket-needs-decision',
      )?.result,
      'fail',
    );
    const withoutAuthoringLabel = runCli([
      ...baseArgs.slice(0, -4),
      ...baseArgs.slice(-2),
    ]);
    assert.equal(withoutAuthoringLabel.passed, false);
    assert.equal(
      withoutAuthoringLabel.findings.find(
        (finding) => finding.id === 'defer-source-marker',
      )?.result,
      'fail',
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

/**
 * Run the built CLI and return its parsed JSON stdout. The CLI exits 1
 * (not 0) whenever any check fails (see printUsage's documented exit-code
 * contract) -- `execFileSync` throws on that non-zero exit the same way
 * it would on a genuine crash, but still attaches the process's own
 * stdout/stderr to the thrown error, so a failing-report invocation is
 * recovered from there instead of being mistaken for a usage/crash error.
 */
function runCli(args: string[]): {
  passed: boolean;
  findings: { id: string; result: string; detail?: string }[];
} {
  try {
    const stdout = execFileSync(process.execPath, [CLI_PATH, ...args], {
      encoding: 'utf8',
      timeout: 60_000,
      cwd: REPO_ROOT,
    });
    return JSON.parse(stdout);
  } catch (error) {
    const stdout = (error as { stdout?: unknown }).stdout;
    if (typeof stdout === 'string' && stdout.trim().length > 0) {
      return JSON.parse(stdout);
    }
    throw error;
  }
}

function runCliRaw(args: string[], cliPath = CLI_PATH) {
  return spawnSync(process.execPath, [cliPath, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    cwd: REPO_ROOT,
  });
}

function suitabilityFooter(score: number): string {
  return `---\n\n_Autopilot suitability: ${score} / 5 -- higher is more autopilot-suitable;\nbelow the configured floor is human-oriented._\n\n<!-- idd-skill-autopilot-suitability: ${score} -->`;
}

function effortFooter(hint: string): string {
  return `_Effort: ${hint} -- author-estimated size; a soft autopilot\nselection tie-breaker only._\n\n<!-- idd-skill-effort: ${hint} -->`;
}

// The leading "# <title>" line and the acceptance-criteria bullet naming a
// concrete verification command (#3289) are both required for the new
// triage-title-missing / triage-a45-verifiability findings to pass:
// without a title, a body otherwise identical to this one fails
// triage-title-missing; without a checkable command/outcome-signal word
// in the acceptance criteria, evaluateSuitabilityLocal's Check 7
// (Verifiability) fails on "thing works" naming no objective signal.
// Verified empirically (suitability-triage.mjs --body-file --verbose and
// a standalone evaluateA4Viability probe) that this body cleanly passes
// all 3 A4 criteria and all 6 evaluated A4.5 checks.
/**
 * `candidateFiles` defaults to one backtick-quoted path, the same default as
 * `childBody`, so an orphan fixture carries the `## Candidate files` section
 * that an S or M orphan must have. Pass `null` to omit the heading, or `[]`
 * for a present heading with no parseable path (the zero-path case).
 */
function orphanBody({
  score = 4,
  effort = 'M',
  includeEffort = true,
  proposedChange = true,
  candidateFiles = ['`src/scripts/example.mts`'],
}: {
  score?: number;
  effort?: string;
  includeEffort?: boolean;
  proposedChange?: boolean;
  candidateFiles?: readonly string[] | null;
} = {}): string {
  return [
    '# Add a sample orphan feature',
    '',
    '## Background',
    '',
    'Some background text.',
    '',
    ...(proposedChange ? ['## Proposed change', '', 'Do the thing.', ''] : []),
    '## Acceptance criteria',
    '',
    '- [ ] `node --test tests/example.test.mts` passes with the new case covered',
    '',
    ...(candidateFiles === null
      ? []
      : [
          '## Candidate files',
          '',
          ...candidateFiles.map((path) => `- ${path}`),
          '',
        ]),
    suitabilityFooter(score),
    ...(includeEffort ? ['', effortFooter(effort)] : []),
  ].join('\n');
}

function roadmapBody({
  score = 3,
  roadmapIdCount = 1,
}: {
  score?: number;
  roadmapIdCount?: number;
} = {}): string {
  const roadmapIdMarkers = Array.from(
    { length: roadmapIdCount },
    () => '<!-- idd-skill-roadmap-id: foo-initiative -->',
  ).join('\n');
  return [
    '## Goal',
    '',
    'Ship the initiative.',
    '',
    '## Background',
    '',
    'Why this exists.',
    '',
    '## Tracks',
    '',
    '- [ ] #100',
    '',
    '## Success criteria',
    '',
    'Everything ships.',
    '',
    roadmapIdMarkers,
    '',
    suitabilityFooter(score),
  ].join('\n');
}

/**
 * `candidateFiles` defaults to one real backtick-quoted path so every
 * caller that does not care about the `candidate-files-not-empty` check
 * (#3191) gets a contract-compliant child body by default. Pass `null`
 * to omit the `## Candidate files` section entirely (heading absent) or
 * `[]` to include the heading with no parseable path (heading present
 * but empty) -- the two distinct zero-path shapes that check exercises.
 *
 * The leading "# <title>" line (#3289) is required for the new
 * triage-title-missing finding to pass; the "- [ ] tests pass" bullet
 * already names an objective outcome signal ("pass"), so no further
 * strengthening was needed for Check 7 (Verifiability) to pass. Verified
 * empirically (suitability-triage.mjs --body-file --verbose and a
 * standalone evaluateA4Viability probe, including the derived bodies the
 * prose-dependency and authoring-marker-minimization-backlog tests below
 * build from this fixture) that this body cleanly passes all 3 A4
 * criteria and all 6 evaluated A4.5 checks.
 */
function childBody({
  score = 5,
  extraMarkers = '',
  candidateFiles = ['`src/scripts/example.mts`'],
  effort = null,
}: {
  score?: number;
  extraMarkers?: string;
  candidateFiles?: readonly string[] | null;
  effort?: string | null;
} = {}): string {
  return [
    '# Add a sample child feature',
    '',
    '## Background',
    '',
    'Context for this task.',
    '',
    '## Proposed change',
    '',
    'Implement the task.',
    '',
    '## Acceptance criteria',
    '',
    '- [ ] tests pass',
    '',
    ...(candidateFiles === null
      ? []
      : [
          '## Candidate files',
          '',
          ...candidateFiles.map((path) => `- ${path}`),
          '',
        ]),
    extraMarkers,
    '',
    suitabilityFooter(score),
    ...(effort === null ? [] : ['', effortFooter(effort)]),
  ].join('\n');
}

function findingResult(
  report: ReturnType<typeof auditAuthoredIssue>,
  id: string,
): 'pass' | 'fail' {
  const finding = report.findings.find((entry) => entry.id === id);
  assert.ok(finding, `expected a finding with id ${id}`);
  return finding.result;
}

// --- Well-formed fixtures (one per shape): every check passes ---

test('a well-formed orphan issue passes every check', () => {
  const report = auditAuthoredIssue(orphanBody(), { shape: 'orphan' });
  assert.equal(report.passed, true);
  for (const finding of report.findings) {
    assert.equal(finding.result, 'pass', `${finding.id}: ${finding.detail}`);
  }
});

test('a well-formed roadmap issue passes every check', () => {
  const report = auditAuthoredIssue(roadmapBody(), { shape: 'roadmap' });
  assert.equal(report.passed, true);
  for (const finding of report.findings) {
    assert.equal(finding.result, 'pass', `${finding.id}: ${finding.detail}`);
  }
});

test('a well-formed child issue passes every check', () => {
  const report = auditAuthoredIssue(childBody(), { shape: 'child' });
  assert.equal(report.passed, true);
  for (const finding of report.findings) {
    assert.equal(finding.result, 'pass', `${finding.id}: ${finding.detail}`);
  }
  // Check 4 (duplicate_or_superseded) fundamentally needs a live GitHub
  // search index and never runs offline -- its finding must always report
  // "not applicable", never a hard pass/fail verdict this linter cannot
  // actually back (#3289).
  const check4 = report.findings.find(
    (entry) => entry.id === 'triage-a45-duplicate_or_superseded',
  );
  assert.ok(check4, 'expected a triage-a45-duplicate_or_superseded finding');
  assert.match(check4.detail, /^not applicable/);
});

// --- triage-a4-*/triage-a45-*/triage-title-missing: A4/A4.5 triage at
// authoring time (#3289) ---

test('triage-a45-verifiability fails on an undocumented either/or acceptance-criteria escape hatch', () => {
  const body = childBody().replace(
    '- [ ] tests pass',
    '- Either add input validation to `parseConfig`, or document why validation is not needed.\n- tests pass',
  );
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(report.passed, false);
  assert.equal(findingResult(report, 'triage-a45-verifiability'), 'fail');
});

test('triage-a4-limited_scope fails on an un-excluded BROAD_SCOPE_PATTERN phrase in prose', () => {
  const body = childBody().replace(
    'Implement the task.',
    'Perform a global refactor of the module boundaries.',
  );
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(report.passed, false);
  assert.equal(findingResult(report, 'triage-a4-limited_scope'), 'fail');
});

test('triage-a4-autonomous_completion passes ordinary key prose in a Proposed change but still fails a dependency (#3721)', () => {
  const title = 'chore(config): tidy the settings file';
  const ordinary = orphanBody().replace(
    'Do the thing.',
    [
      'Leave every other key alone.',
      'A misspelled key would still validate.',
      'The yq checks pin the key names.',
    ].join('\n'),
  );
  const ordinaryReport = auditAuthoredIssue(ordinary, {
    shape: 'orphan',
    title,
  });
  assert.equal(
    findingResult(ordinaryReport, 'triage-a4-autonomous_completion'),
    'pass',
  );
  assert.equal(ordinaryReport.passed, true);

  // The audit never passes structural evidence, so a dependency is not
  // demoted here either (the issue keeps that rule).
  const dependent = orphanBody().replace(
    'Do the thing.',
    'We need the deploy key from ops.',
  );
  const dependentReport = auditAuthoredIssue(dependent, {
    shape: 'orphan',
    title,
  });
  assert.equal(dependentReport.passed, false);
  assert.equal(
    findingResult(dependentReport, 'triage-a4-autonomous_completion'),
    'fail',
  );
});

test('a failing triage finding is downgraded to a warning (not a failure) under --expect-bucket', () => {
  const body = withAuthoringBucket(
    childBody().replace(
      '- [ ] tests pass',
      '- Either add input validation to `parseConfig`, or document why validation is not needed.\n- tests pass',
    ),
    'needs-decision',
  );
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    labels: ['status:needs-decision'],
    expectedAuthoringBucket: 'needs-decision',
  });
  assert.equal(report.passed, true);
  const finding = report.findings.find(
    (entry) => entry.id === 'triage-a45-verifiability',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, 'warning');
});

test('the roadmap shape never reports a failing triage finding, even for an otherwise-triage-failing body', () => {
  const body = roadmapBody().replace(
    'Ship the initiative.',
    'Perform a global refactor of the module boundaries.',
  );
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  for (const finding of report.findings) {
    if (finding.id.startsWith('triage-')) {
      assert.equal(finding.result, 'pass', `${finding.id}: ${finding.detail}`);
    }
  }
});

test('triage-title-missing passes when a leading "# <title>" body line is present', () => {
  const report = auditAuthoredIssue(childBody(), { shape: 'child' });
  assert.equal(findingResult(report, 'triage-title-missing'), 'pass');
});

test('triage-title-missing passes when --title is supplied and the body has no leading title line', () => {
  const body = childBody().replace('# Add a sample child feature\n\n', '');
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    title: 'Add a sample child feature',
  });
  assert.equal(findingResult(report, 'triage-title-missing'), 'pass');
});

test('triage-title-missing fails when neither --title nor a leading "# <title>" body line is present', () => {
  const body = childBody().replace('# Add a sample child feature\n\n', '');
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(report.passed, false);
  assert.equal(findingResult(report, 'triage-title-missing'), 'fail');
  // A missing title also suppresses every A4.5 finding as "not evaluated"
  // (never a false pass or a noisy Check-2/Coherence fail cascade) --
  // A4's own three criteria stay title-independent and still evaluate.
  const verifiability = report.findings.find(
    (entry) => entry.id === 'triage-a45-verifiability',
  );
  assert.equal(verifiability?.result, 'pass');
  assert.match(verifiability?.detail ?? '', /^not evaluated/);
});

test('triage-title-missing never fails for the roadmap shape, even with no title at all', () => {
  const report = auditAuthoredIssue(roadmapBody(), { shape: 'roadmap' });
  assert.equal(findingResult(report, 'triage-title-missing'), 'pass');
});

test('triage-title-missing is not applicable (not a warning) under --expect-bucket, even with no title at all', () => {
  // A bucket body's own distinct Background/Required action/Ready signal
  // shape carries no title convention (unlike the ready orphan/child
  // shapes) -- this follows the same isBucketAudit "not applicable"
  // convention as required-headings/suitability-marker/
  // roadmap-tracks-parse, not the A4/A4.5 findings' fail-to-warning one.
  const body = withAuthoringBucket(
    '## Background\n\nContext for the decision.\n\n## Required action\n\nDecide the thing.',
    'needs-decision',
  );
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:needs-decision'],
    expectedAuthoringBucket: 'needs-decision',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'triage-title-missing',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, undefined);
});

// --- suitability-marker: exactly one, coherent 1-5 ---

test('suitability-marker fails when the marker is missing', () => {
  const body = '## Background\n\n## Proposed change\n\n## Acceptance criteria';
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(findingResult(report, 'suitability-marker'), 'fail');
});

test('suitability-marker fails on a single malformed (out-of-range) value', () => {
  const body = `${orphanBody({ includeEffort: false }).replace(
    '<!-- idd-skill-autopilot-suitability: 4 -->',
    '<!-- idd-skill-autopilot-suitability: 7 -->',
  )}`;
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(findingResult(report, 'suitability-marker'), 'fail');
});

test('suitability-marker fails on duplicate occurrences even when the values agree', () => {
  const body = `${orphanBody({ includeEffort: false })}\n\n<!-- idd-skill-autopilot-suitability: 4 -->`;
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'suitability-marker',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /found 2/);
});

// --- suitability-blocked-by-human: cross-field invariant ---

test('suitability-blocked-by-human fails when score is 1 without the label', () => {
  const body = orphanBody({ score: 1, includeEffort: false });
  const report = auditAuthoredIssue(body, { shape: 'orphan', labels: [] });
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'fail');
});

test('suitability-blocked-by-human passes when score is 1 with the label present', () => {
  const body = orphanBody({ score: 1, includeEffort: false });
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:blocked-by-human'],
  });
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'pass');
});

test('suitability-blocked-by-human is not applicable for scores other than 1', () => {
  const report = auditAuthoredIssue(orphanBody({ score: 4 }), {
    shape: 'orphan',
    labels: [],
  });
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'pass');
});

// --- authoring-bucket: needs-decision | blocked-by-human (#2639) ---

function withAuthoringBucket(body: string, value: string): string {
  return `${body}\n\n<!-- idd-skill-authoring-bucket: ${value} -->`;
}

test('authoring-bucket-needs-decision fails when the marker reads needs-decision without the label', () => {
  const body = withAuthoringBucket(orphanBody({ score: 4 }), 'needs-decision');
  const report = auditAuthoredIssue(body, { shape: 'orphan', labels: [] });
  assert.equal(
    findingResult(report, 'authoring-bucket-needs-decision'),
    'fail',
  );
});

test('authoring-bucket-needs-decision passes when the marker reads needs-decision with the label present', () => {
  const body = withAuthoringBucket(orphanBody({ score: 4 }), 'needs-decision');
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:needs-decision'],
  });
  assert.equal(
    findingResult(report, 'authoring-bucket-needs-decision'),
    'pass',
  );
});

test('authoring-bucket-needs-decision is not applicable when no marker is present (no regression)', () => {
  const report = auditAuthoredIssue(orphanBody({ score: 4 }), {
    shape: 'orphan',
    labels: [],
  });
  assert.equal(
    findingResult(report, 'authoring-bucket-needs-decision'),
    'pass',
  );
});

test('suitability-blocked-by-human fails when the marker reads blocked-by-human without the label, even at a non-1 score (existing behavior extended)', () => {
  const body = withAuthoringBucket(
    orphanBody({ score: 4 }),
    'blocked-by-human',
  );
  const report = auditAuthoredIssue(body, { shape: 'orphan', labels: [] });
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'fail');
});

test('suitability-blocked-by-human passes when the marker reads blocked-by-human with the label present', () => {
  const body = withAuthoringBucket(
    orphanBody({ score: 4 }),
    'blocked-by-human',
  );
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:blocked-by-human'],
  });
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'pass');
});

test('suitability-blocked-by-human is not applicable when the marker reads needs-decision, even at score 1 (marker takes precedence over the fallback)', () => {
  const body = withAuthoringBucket(
    orphanBody({ score: 1, includeEffort: false }),
    'needs-decision',
  );
  const report = auditAuthoredIssue(body, { shape: 'orphan', labels: [] });
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'pass');
});

test('suitability-blocked-by-human still falls back to the suitability-1 rule when no marker is present (no regression)', () => {
  const body = orphanBody({ score: 1, includeEffort: false });
  const report = auditAuthoredIssue(body, { shape: 'orphan', labels: [] });
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'fail');
});

test('a malformed authoring-bucket marker (unrecognized token) is treated as no bucket, not a hard failure', () => {
  const body = withAuthoringBucket(orphanBody({ score: 4 }), 'wrong-token');
  const report = auditAuthoredIssue(body, { shape: 'orphan', labels: [] });
  assert.equal(
    findingResult(report, 'authoring-bucket-needs-decision'),
    'pass',
  );
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'pass');
});

test('repeated authoring-bucket markers with disagreeing values are treated as no bucket, not a hard failure', () => {
  const body = `${withAuthoringBucket(orphanBody({ score: 1, includeEffort: false }), 'needs-decision')}\n\n<!-- idd-skill-authoring-bucket: blocked-by-human -->`;
  const report = auditAuthoredIssue(body, { shape: 'orphan', labels: [] });
  // Disagreeing markers fail-safe to "no bucket", so the suitability-1
  // fallback rule re-applies (score is 1 and no label was provided).
  assert.equal(findingResult(report, 'suitability-blocked-by-human'), 'fail');
  assert.equal(
    findingResult(report, 'authoring-bucket-needs-decision'),
    'pass',
  );
});

// --- authoring-bucket-marker-required: --expect-bucket enforcement (#2639 follow-up) ---

test('authoring-bucket-marker-required is not applicable when no bucket is expected (ready publish or legacy body)', () => {
  const report = auditAuthoredIssue(orphanBody({ score: 4 }), {
    shape: 'orphan',
    labels: [],
  });
  assert.equal(
    findingResult(report, 'authoring-bucket-marker-required'),
    'pass',
  );
});

test('authoring-bucket-marker-required fails when a needs-decision bucket is expected but no marker is present', () => {
  const report = auditAuthoredIssue(orphanBody({ score: 4 }), {
    shape: 'orphan',
    labels: [],
    expectedAuthoringBucket: 'needs-decision',
  });
  assert.equal(
    findingResult(report, 'authoring-bucket-marker-required'),
    'fail',
  );
});

test('authoring-bucket-marker-required passes when the expected bucket marker matches', () => {
  const body = withAuthoringBucket(orphanBody({ score: 4 }), 'needs-decision');
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:needs-decision'],
    expectedAuthoringBucket: 'needs-decision',
  });
  assert.equal(
    findingResult(report, 'authoring-bucket-marker-required'),
    'pass',
  );
});

test('authoring-bucket-marker-required fails when the marker disagrees with the expected bucket', () => {
  const body = withAuthoringBucket(
    orphanBody({ score: 4 }),
    'blocked-by-human',
  );
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:blocked-by-human'],
    expectedAuthoringBucket: 'needs-decision',
  });
  assert.equal(
    findingResult(report, 'authoring-bucket-marker-required'),
    'fail',
  );
});

test('authoring-bucket-marker-required distinguishes a missing marker from a malformed one in its detail', () => {
  const missingBody = '## Background\n\nContext.\n\nNo marker at all here.';
  const missing = auditAuthoredIssue(missingBody, {
    shape: 'orphan',
    labels: [],
    expectedAuthoringBucket: 'needs-decision',
  });
  const missingFinding = missing.findings.find(
    (entry) => entry.id === 'authoring-bucket-marker-required',
  );
  assert.match(missingFinding?.detail ?? '', /none was found/);

  const malformedBody = withAuthoringBucket(orphanBody({ score: 4 }), 'nope');
  const malformed = auditAuthoredIssue(malformedBody, {
    shape: 'orphan',
    labels: [],
    expectedAuthoringBucket: 'needs-decision',
  });
  const malformedFinding = malformed.findings.find(
    (entry) => entry.id === 'authoring-bucket-marker-required',
  );
  assert.match(malformedFinding?.detail ?? '', /malformed/);
});

test('a value-less authoring-bucket marker is treated as malformed, not missing (#2648 review, Copilot)', () => {
  const body = `${orphanBody({ score: 4 })}\n\n<!-- idd-skill-authoring-bucket: -->`;
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: [],
    expectedAuthoringBucket: 'needs-decision',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-bucket-marker-required',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /malformed/);
});

// --- bucket audits (--expect-bucket) skip the ready-shape-only checks (#2648 review, Codex) ---

test('suitability-marker is not applicable during a bucket audit, even with no suitability footer at all', () => {
  const body = withAuthoringBucket(
    '## Background\n\nContext for the decision.\n\n## Required action\n\nDecide the thing.',
    'needs-decision',
  );
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:needs-decision'],
    expectedAuthoringBucket: 'needs-decision',
  });
  assert.equal(findingResult(report, 'suitability-marker'), 'pass');
});

test('required-headings is not applicable during a bucket audit, even with a non-ready-shape heading set', () => {
  const body = withAuthoringBucket(
    '## Background\n\nContext for the decision.\n\n## Required action\n\nDecide the thing.\n\n## Ready signal\n\nClose once decided.',
    'blocked-by-human',
  );
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:blocked-by-human'],
    expectedAuthoringBucket: 'blocked-by-human',
  });
  assert.equal(report.passed, true);
  assert.equal(findingResult(report, 'required-headings'), 'pass');
});

// --- marker-prefix-consistency ---

test('marker-prefix-consistency fails when a marker uses the wrong prefix', () => {
  const body = `${childBody({ extraMarkers: '<!-- idd-template-roadmap-id: foo -->' })}`;
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    markerPrefix: 'idd-skill',
  });
  assert.equal(findingResult(report, 'marker-prefix-consistency'), 'fail');
});

test('marker-prefix-consistency passes when every marker uses the resolved prefix', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    markerPrefix: 'idd-skill',
  });
  assert.equal(findingResult(report, 'marker-prefix-consistency'), 'pass');
});

test('marker-prefix-consistency detects a mismatch when markerPrefix contains regex metacharacters', () => {
  // A prefix capture group narrowed to [a-z0-9-] would never match a marker
  // under a `.`/`+`-bearing prefix at all (right or wrong), silently
  // reporting a false pass instead of flagging the mismatch below.
  const body = childBody({
    extraMarkers: '<!-- other.prefix+x-roadmap-id: foo -->',
  }).replace(/idd-skill/g, 'a.b+c');
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    markerPrefix: 'a.b+c',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'marker-prefix-consistency',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /other\.prefix\+x-roadmap-id/);
});

test('marker-prefix-consistency passes when a regex-metacharacter markerPrefix matches every marker', () => {
  const body = childBody().replace(/idd-skill/g, 'a.b+c');
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    markerPrefix: 'a.b+c',
  });
  assert.equal(findingResult(report, 'marker-prefix-consistency'), 'pass');
});

test('marker-prefix-consistency detects a wrong-prefix marker that is also missing its value', () => {
  // A mandatory `:` in the scan regex would let a malformed, valueless,
  // wrong-prefix marker evade detection entirely — but it is still
  // evidence of a prefix leak and must be flagged.
  const body = childBody({
    extraMarkers: '<!-- other-roadmap-id -->',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    markerPrefix: 'idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'marker-prefix-consistency',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /other-roadmap-id/);
});

test('markerPrefix normalization trims accidental whitespace', () => {
  const body = childBody();
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    markerPrefix: '  idd-skill  ',
  });
  assert.equal(report.markerPrefix, 'idd-skill');
  assert.equal(findingResult(report, 'marker-prefix-consistency'), 'pass');
  assert.equal(findingResult(report, 'suitability-marker'), 'pass');
});

// --- required-headings ---

test('required-headings fails when a required heading is missing', () => {
  const body = orphanBody({ proposedChange: false });
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'required-headings',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /Proposed change/);
});

test('required-headings passes when an anyOf alternative is used', () => {
  const body = [
    '## Goal',
    '',
    '## Proposed change',
    '',
    '## Acceptance criteria',
    '',
    suitabilityFooter(4),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(findingResult(report, 'required-headings'), 'pass');
});

test('required-headings ignores a heading-shaped line inside a fenced code block', () => {
  // A pasted template/example snippet containing "## Proposed change" only
  // inside a fence must not count as satisfying the real requirement.
  const body = [
    '## Background',
    '',
    '```markdown',
    '## Proposed change',
    '```',
    '',
    '## Acceptance criteria',
    '',
    suitabilityFooter(4),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'required-headings',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /Proposed change/);
});

test('required-headings still finds a heading that appears after a closed fence', () => {
  const body = [
    '## Background',
    '',
    '```markdown',
    'example content',
    '```',
    '',
    '## Proposed change',
    '',
    '## Acceptance criteria',
    '',
    suitabilityFooter(4),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(findingResult(report, 'required-headings'), 'pass');
});

test('required-headings does not let a literal ``` line inside a 4-backtick fence close it early', () => {
  // Per CommonMark, a closing fence must be at least as long as the
  // opening one, so a 4-backtick block may safely contain a 3-backtick
  // line as literal content. A length-blind fence tracker would treat
  // that inner ``` as a close and then read "## Proposed change" below
  // it as a real heading, even though it is still inside the fence.
  const body = [
    '## Background',
    '',
    '````markdown',
    '```',
    '## Proposed change',
    '```',
    '````',
    '',
    '## Acceptance criteria',
    '',
    suitabilityFooter(4),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'required-headings',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /Proposed change/);
});

test('required-headings tolerates up to 3 leading spaces on an ATX heading', () => {
  // CommonMark allows up to 3 leading spaces before a `##` heading; a
  // column-0-only regex would wrongly report this as missing.
  const body = [
    '   ## Background',
    '',
    '## Proposed change',
    '',
    '  ## Acceptance criteria',
    '',
    suitabilityFooter(4),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(findingResult(report, 'required-headings'), 'pass');
});

test('required-headings does not tolerate 4+ leading spaces on an ATX heading', () => {
  // 4+ leading spaces is an indented code line under CommonMark, not a
  // heading, so this must still fail.
  const body = [
    '## Background',
    '',
    '    ## Proposed change',
    '',
    '## Acceptance criteria',
    '',
    suitabilityFooter(4),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'required-headings',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /Proposed change/);
});

// --- roadmap-tracks-parse (#2765) ---

test('roadmap-tracks-parse passes when every Tracks checkbox line resolves to a reference', () => {
  // roadmapBody()'s default Tracks section is `- [ ] #100`, which already
  // resolves via the leading-form parser.
  const report = auditAuthoredIssue(roadmapBody(), { shape: 'roadmap' });
  assert.equal(findingResult(report, 'roadmap-tracks-parse'), 'pass');
  const finding = report.findings.find(
    (entry) => entry.id === 'roadmap-tracks-parse',
  );
  assert.equal(finding?.severity, undefined);
});

test('roadmap-tracks-parse passes on the trailing (#N) shape (#2765)', () => {
  const body = roadmapBody().replace(
    '- [ ] #100',
    '- [ ] Track 1: some description (#100)',
  );
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  assert.equal(findingResult(report, 'roadmap-tracks-parse'), 'pass');
});

test('roadmap-tracks-parse passes on an empty Tracks section (no checkbox lines yet, #2765)', () => {
  // The issue-authoring contract explicitly allows a roadmap shell to
  // publish with an empty `## Tracks` section until child issue numbers
  // exist (skills/issue-authoring/references/workflow-boundary.md); this
  // must never fail as if it were an unresolved checkbox line.
  const body = roadmapBody().replace(
    '- [ ] #100',
    '_No tracks published yet._',
  );
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  const finding = report.findings.find(
    (entry) => entry.id === 'roadmap-tracks-parse',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, undefined);
});

test('roadmap-tracks-parse still slices the Tracks section when it is the last content in the body, no trailing heading (#2765)', () => {
  const body = [
    '## Goal',
    '',
    'Ship the initiative.',
    '',
    '## Background',
    '',
    'Why this exists.',
    '',
    '## Tracks',
    '',
    '- [ ] Track 1: no reference here at all',
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  const finding = report.findings.find(
    (entry) => entry.id === 'roadmap-tracks-parse',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /no reference here at all/);
});

test('roadmap-tracks-parse fails when every Tracks checkbox line carries no issue reference at all (#2765)', () => {
  const body = roadmapBody().replace(
    '- [ ] #100',
    '- [ ] Track 1: no reference here at all',
  );
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  const finding = report.findings.find(
    (entry) => entry.id === 'roadmap-tracks-parse',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /no reference here at all/);
});

test('roadmap-tracks-parse warns (does not fail) when only some Tracks checkbox lines resolve (#2765)', () => {
  const body = roadmapBody().replace(
    '- [ ] #100',
    ['- [ ] #100', '- [ ] Track 2: no reference here at all'].join('\n'),
  );
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  const finding = report.findings.find(
    (entry) => entry.id === 'roadmap-tracks-parse',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /no reference here at all/);
  // A warning-severity finding must never flip the overall report to failed.
  assert.equal(report.passed, true);
});

test('roadmap-tracks-parse treats a qualified owner/repo#N reference as unverifiable, not malformed, when no --current-repo context is passed (#2765 review, Codex)', () => {
  // The documented local CLI invocation never passes --current-repo, and
  // $GITHUB_REPOSITORY is only set by GitHub Actions, so `currentRepo` is
  // commonly undefined outside CI. A well-formed roadmap using the
  // qualified trailing form must not hard-fail just because this run
  // lacks repo context to verify the reference.
  const body = roadmapBody().replace(
    '- [ ] #100',
    '- [ ] Track 1: some description (kurone-kito/idd-skill#100)',
  );
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  const finding = report.findings.find(
    (entry) => entry.id === 'roadmap-tracks-parse',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, undefined);
});

test('roadmap-tracks-parse still resolves a qualified owner/repo#N reference normally when --current-repo IS passed (#2765)', () => {
  const body = roadmapBody().replace(
    '- [ ] #100',
    '- [ ] Track 1: some description (kurone-kito/idd-skill#100)',
  );
  const report = auditAuthoredIssue(body, {
    shape: 'roadmap',
    currentRepo: 'kurone-kito/idd-skill',
  });
  assert.equal(findingResult(report, 'roadmap-tracks-parse'), 'pass');
  // A cross-repo qualified reference is still correctly rejected (not
  // "unverifiable") once repo context IS available.
  const crossRepoBody = roadmapBody().replace(
    '- [ ] #100',
    '- [ ] Track 1: some description (other/repo#100)',
  );
  const crossRepoReport = auditAuthoredIssue(crossRepoBody, {
    shape: 'roadmap',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const crossRepoFinding = crossRepoReport.findings.find(
    (entry) => entry.id === 'roadmap-tracks-parse',
  );
  assert.equal(crossRepoFinding?.result, 'fail');
});

test('roadmap-tracks-parse is not applicable outside the roadmap shape', () => {
  const report = auditAuthoredIssue(orphanBody(), { shape: 'orphan' });
  assert.equal(findingResult(report, 'roadmap-tracks-parse'), 'pass');
});

test('roadmap-tracks-parse is not applicable during a bucket audit', () => {
  const body = [
    '<!-- idd-skill-authoring-bucket: needs-decision -->',
    '## Background',
    '',
    'Some background text needing a maintainer decision.',
  ].join('\n');
  const report = auditAuthoredIssue(body, {
    shape: 'roadmap',
    expectedAuthoringBucket: 'needs-decision',
  });
  assert.equal(findingResult(report, 'roadmap-tracks-parse'), 'pass');
});

// --- dependency-marker-rule ---

test('dependency-marker-rule fails when a child issue carries a roadmap-id marker', () => {
  const body = childBody({
    extraMarkers: '<!-- idd-skill-roadmap-id: foo -->',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'dependency-marker-rule'), 'fail');
});

test('dependency-marker-rule passes for a child issue with no roadmap-id marker', () => {
  const report = auditAuthoredIssue(childBody(), { shape: 'child' });
  assert.equal(findingResult(report, 'dependency-marker-rule'), 'pass');
});

test('dependency-marker-rule fails when a roadmap issue is missing its roadmap-id marker', () => {
  const body = roadmapBody({ roadmapIdCount: 0 });
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  assert.equal(findingResult(report, 'dependency-marker-rule'), 'fail');
});

test('dependency-marker-rule fails when a roadmap issue has duplicate roadmap-id markers', () => {
  const body = roadmapBody({ roadmapIdCount: 2 });
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  assert.equal(findingResult(report, 'dependency-marker-rule'), 'fail');
});

test('dependency-marker-rule fails when an orphan issue carries a blocked-by marker', () => {
  const body = orphanBody().replace(
    '## Background',
    '<!-- idd-skill-blocked-by: some-roadmap -->\n\n## Background',
  );
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(findingResult(report, 'dependency-marker-rule'), 'fail');
});

test('dependency-marker-rule agrees with extractBlockedByRoadmapMarkers that a blocked-by marker only quoted inline is not real (#2441-shaped, #3281)', () => {
  // Reproduces the exact shape reported against issue #2441: the body's
  // only blocked-by marker sits inside an inline code span, illustrating
  // the marker's own syntax rather than declaring a real dependency.
  // Before #3281, Discover's extractBlockedByRoadmapMarkers read the raw
  // body (no masking at all) and disagreed with auditAuthoredIssue (which
  // already masked code here) — this asserts both now agree.
  const body = orphanBody().replace(
    '## Background',
    'See `<!-- idd-skill-blocked-by: some-roadmap -->` for syntax.\n\n## Background',
  );
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(findingResult(report, 'dependency-marker-rule'), 'pass');
  assert.deepEqual(extractBlockedByRoadmapMarkers(body), []);
});

test('dependency-marker-rule fails when a child blocked-by marker is missing its value', () => {
  // A blocked-by marker with no `: <roadmap-id>` value looks present to the
  // author but is invisible to Discover's extractBlockedByRoadmapMarkers,
  // silently defeating the intended dependency.
  const body = childBody({ extraMarkers: '<!-- idd-skill-blocked-by -->' });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-marker-rule',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /malformed/);
});

test('dependency-marker-rule fails when a child blocked-by marker has an empty value', () => {
  const body = childBody({ extraMarkers: '<!-- idd-skill-blocked-by: -->' });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-marker-rule',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /malformed/);
});

test('dependency-marker-rule passes when a child blocked-by marker has a real value', () => {
  const body = childBody({
    extraMarkers: '<!-- idd-skill-blocked-by: some-roadmap -->',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'dependency-marker-rule'), 'pass');
});

test('dependency-marker-rule fails when a roadmap blocked-by marker is missing its value', () => {
  const body = roadmapBody().replace(
    '## Success criteria',
    '<!-- idd-skill-blocked-by -->\n\n## Success criteria',
  );
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-marker-rule',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(
    finding?.detail ?? '',
    /blocked-by marker is present but malformed/,
  );
});

test('dependency-marker-rule ignores a roadmap-id marker that only appears inside a fenced example', () => {
  // A pasted contract-example snippet showing marker syntax must not make
  // an orphan/child draft look like it carries a real roadmap-id marker.
  const body = childBody({
    extraMarkers: [
      'For reference, a roadmap marker looks like:',
      '',
      '```markdown',
      '<!-- idd-skill-roadmap-id: some-roadmap -->',
      '```',
    ].join('\n'),
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'dependency-marker-rule'), 'pass');
});

test('dependency-marker-rule still fails when a roadmap issue only has its marker inside a fence', () => {
  // The converse: a roadmap-id marker that exists ONLY inside a fence does
  // not count as the real, required marker for a roadmap issue.
  const body = [
    '## Goal',
    '',
    '## Background',
    '',
    '## Tracks',
    '',
    '## Success criteria',
    '',
    '```markdown',
    '<!-- idd-skill-roadmap-id: some-roadmap -->',
    '```',
    '',
    suitabilityFooter(3),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-marker-rule',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /found 0/);
});

test('dependency-marker-rule fails when the roadmap-id marker is present but missing its value', () => {
  // A single well-shaped-but-valueless marker (no `: <roadmap-id>`) passes
  // the loose occurrence count but must still fail as malformed, so a
  // roadmap draft is never left with no discoverable roadmap ID.
  const body = roadmapBody({ roadmapIdCount: 0 }).replace(
    '## Success criteria\n\nEverything ships.\n\n',
    '## Success criteria\n\nEverything ships.\n\n<!-- idd-skill-roadmap-id -->\n\n',
  );
  const report = auditAuthoredIssue(body, { shape: 'roadmap' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-marker-rule',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /malformed/);
});

// --- dependency-line-grammar (#3285) ---

/**
 * Runs `auditAuthoredIssue` on a well-formed child body with `markerLine`
 * spliced in as its `extraMarkers` content, and returns the resulting
 * `dependency-line-grammar` finding alongside the marker's own 1-based
 * line number in the assembled body -- computed from the actual body
 * text rather than hardcoded, so these tests don't silently drift if
 * `childBody`'s own template shape ever changes.
 */
function dependencyLineGrammarFinding(
  markerLine: string,
  options: object = {},
) {
  const body = childBody({ extraMarkers: markerLine });
  const report = auditAuthoredIssue(body, { shape: 'child', ...options });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding, 'expected a dependency-line-grammar finding');
  const lineNumber = body.split('\n').indexOf(markerLine) + 1;
  assert.ok(lineNumber > 0, 'expected to find the marker line in the body');
  return {
    report,
    finding: finding as NonNullable<typeof finding>,
    lineNumber,
  };
}

test('dependency-line-grammar fails on an emphasis-wrapped keyword with a colon inside the emphasis', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    '**Blocked by:** #12',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a list item with an emphasis-wrapped keyword', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    '- **Blocked by** #12',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on an underscore-emphasis-wrapped keyword (C1 review: `_` is a word character, defeating a naive \\b boundary)', () => {
  const { report, finding, lineNumber } =
    dependencyLineGrammarFinding('_Blocked by_ #12');
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a Markdown-link reference instead of a plain token', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    'Blocked by [#12](https://github.com/kurone-kito/idd-skill/issues/12)',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a mid-line Blocked by mention (#1545-shaped)', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    'Parent roadmap: #1. Blocked by #12 (details below)',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a full-width colon after the keyword', () => {
  const { report, finding, lineNumber } =
    dependencyLineGrammarFinding('Blocked by：#12');
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a hyphenated "Blocked-by" spelling', () => {
  const { report, finding, lineNumber } =
    dependencyLineGrammarFinding('Blocked-by #12');
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a camelCase "BlockedBy" spelling', () => {
  const { report, finding, lineNumber } =
    dependencyLineGrammarFinding('BlockedBy #12');
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a hyphenated "Depends-on" spelling', () => {
  const { report, finding, lineNumber } =
    dependencyLineGrammarFinding('Depends-on #12');
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a hidden dependency line inside an HTML comment', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    '<!-- Blocked by #12 -->',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a cross-repository token when currentRepo is known and does not match', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    'Blocked by other-org/other-repo#5',
    { currentRepo: 'kurone-kito/idd-skill' },
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
  assert.match(finding.detail, /other-org\/other-repo#5/);
});

test('dependency-line-grammar passes a bare Blocked by line', () => {
  const { finding } = dependencyLineGrammarFinding('Blocked by #12');
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar passes a list item with a colon and multiple refs', () => {
  const { finding } = dependencyLineGrammarFinding('- Blocked by: #12, #13');
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar passes a blockquoted Depends on line', () => {
  const { finding } = dependencyLineGrammarFinding('> Depends on #12');
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar passes an ordered-list Blocked by line', () => {
  const { finding } = dependencyLineGrammarFinding('1. Blocked by #12');
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar passes a nested/indented list continuation line (no false positive from re-masking, #3285 review)', () => {
  const body = childBody({
    extraMarkers: '- parent item\n    - Blocked by: #12, #13',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'dependency-line-grammar'), 'pass');
});

test('dependency-line-grammar passes a Blocked by mention quoted inside an inline code span', () => {
  const { finding } = dependencyLineGrammarFinding(
    'See `Blocked by #12` for an example of the encoding.',
  );
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar passes a Refs #N (non-blocking) line', () => {
  const { finding } = dependencyLineGrammarFinding('Refs #12 (non-blocking)');
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar passes a real sequential-roadmap blocked-by marker', () => {
  const { finding } = dependencyLineGrammarFinding(
    '<!-- idd-skill-blocked-by: some-roadmap -->',
  );
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar passes a real sequential-roadmap blocked-by marker whose value happens to look like an issue reference (final review round, Copilot: extractBlockedByRoadmapMarkers accepts any non-whitespace value)', () => {
  const { finding } = dependencyLineGrammarFinding(
    '<!-- idd-skill-blocked-by: #12 -->',
  );
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar still fails a blocked-by-shaped mention whose marker prefix does not match the configured one', () => {
  const { finding } = dependencyLineGrammarFinding(
    '<!-- other-prefix-blocked-by: #12 -->',
  );
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar passes a same-repo qualified reference when currentRepo is not supplied (unverifiable, not malformed)', () => {
  const { finding } = dependencyLineGrammarFinding(
    'Blocked by kurone-kito/idd-skill#1391',
  );
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar does not treat "unblocked by" as a keyword mention (C1 round 2 review: pins the boundary check still excludes a real word prefix after the \\b removal)', () => {
  const { finding } = dependencyLineGrammarFinding(
    'This work is unblocked by the recent fix in #12.',
  );
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar fails on a second, independent mid-line mention following a valid declaration on the same line (E2 review, Copilot: "Blocked by #12. Depends on #13")', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    'Blocked by #12. Depends on #13',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
  assert.match(finding.detail, /Depends on/);
});

test('dependency-line-grammar fails on a second, independent mid-line mention joined by "and" on the same line (E2 review, Copilot: "Blocked by #12 and Depends on #13")', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    'Blocked by #12 and Depends on #13',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
  assert.match(finding.detail, /Depends on/);
});

test('dependency-line-grammar still accepts the first, genuinely valid declaration on a line that also carries a later independent mention (no double-counting the accepted numbers)', () => {
  const body = childBody({
    extraMarkers: 'Blocked by #12. Depends on #13',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  // The line fails overall (the second mention is a genuine defect), but
  // this pins that the failure text names the SECOND mention, not the
  // first well-formed "Blocked by #12" -- a wrong diagnosis would point
  // the author at the wrong half of the line.
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
  assert.doesNotMatch(finding.detail, /"Blocked by"/);
});

test('dependency-line-grammar fails on a syntactically token-shaped but malformed reference (E2 review, Copilot: "Blocked by #12foo" has no word boundary after the digits)', () => {
  const { report, finding, lineNumber } =
    dependencyLineGrammarFinding('Blocked by #12foo');
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a non-positive issue number (E2 review, Copilot: "Blocked by #0" is excluded by consumeDependencyReferenceList\'s target > 0 check)', () => {
  const { report, finding, lineNumber } =
    dependencyLineGrammarFinding('Blocked by #0');
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar fails on a hidden HTML-comment mention immediately following a valid declaration on the same line (E10 review, Copilot: masked comment content reads as pure separator whitespace)', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    'Blocked by #12 <!-- Depends on #13 -->',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
  assert.match(finding.detail, /Depends on/);
});

test('dependency-line-grammar fails on an invalid token mixed in with an otherwise-valid list (final review round, Copilot: "Blocked by #0, #12" must not pass merely because #12 alone is valid)', () => {
  const { report, finding, lineNumber } =
    dependencyLineGrammarFinding('Blocked by #0, #12');
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
  assert.match(finding.detail, /"#0"/);
});

test('dependency-line-grammar fails on an invalid token in a GitHub-wrapped continuation line', () => {
  const body = childBody({
    extraMarkers: 'Blocked by #12,\n#0, #13',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, /"#0"/);
});

test('dependency-line-grammar attributes a continuation-line invalid token to its OWN physical line, not the keyword line (final review round, Copilot: "Blocked by #12,\\n#0" previously reported "line 1" for a token actually on line 2)', () => {
  const keywordLine = 'Blocked by #12,';
  const continuationLine = '#0';
  const body = childBody({
    extraMarkers: `${keywordLine}\n${continuationLine}`,
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
  const bodyLines = body.split('\n');
  const keywordLineNo = bodyLines.indexOf(keywordLine) + 1;
  const continuationLineNo = bodyLines.indexOf(continuationLine) + 1;
  assert.ok(keywordLineNo > 0 && continuationLineNo > 0);
  assert.match(finding.detail, new RegExp(`line ${continuationLineNo}: "#0"`));
  assert.doesNotMatch(
    finding.detail,
    new RegExp(`line ${keywordLineNo}: "#0"`),
  );
});

test('dependency-line-grammar fails on an invalid-only continuation line, not just a mixed one (final review round, Copilot: "Blocked by #12,\\n#0")', () => {
  const body = childBody({
    extraMarkers: 'Blocked by #12,\n#0',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, /"#0"/);
});

test('dependency-line-grammar fails on a same-repo qualified reference with a non-positive number (final review round, Copilot: "Blocked by kurone-kito/idd-skill#0, #12" -- must not be misreported as cross-repository)', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    'Blocked by kurone-kito/idd-skill#0, #12',
    { currentRepo: 'kurone-kito/idd-skill' },
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
  assert.match(finding.detail, /"kurone-kito\/idd-skill#0"/);
  assert.doesNotMatch(finding.detail, /names another repository/);
});

test('dependency-line-grammar fails on a hidden mention inside an HTML comment PRECEDING a valid declaration on the same line (final review round, Copilot: "<!-- Depends on #13 --> Blocked by #12" -- the suffix-only rescan previously dropped this)', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    '<!-- Depends on #13 --> Blocked by #12',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
  assert.match(finding.detail, /Depends on/);
});

test('dependency-line-grammar fails on a reference-style Markdown-link mention (final review round, CodeRabbit: "Blocked by [#12][ref]")', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [#12][ref]\n\n[ref]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.equal(report.passed, false);
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar resolves a reference-style Markdown-link definition when the label has no issue number', () => {
  const markerLine = 'Blocked by [Issue 12][ref]';
  const body = childBody({
    extraMarkers: `${markerLine}\n\n[ref]: https://github.com/kurone-kito/idd-skill/issues/12`,
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  const lineNumber = body.split('\n').indexOf(markerLine) + 1;
  assert.equal(report.passed, false);
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

test('dependency-line-grammar resolves a reference-style link whose label wraps across a nonblank line', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref\nlabel]\n\n' +
      '[ref label]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar resolves a multiline shortcut reference link', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue\n12]\n\n' +
      '[Issue 12]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar resolves a multiline collapsed reference link', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue\n12][]\n\n' +
      '[Issue 12]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar leaves reference labels with multiple line endings unresolved', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref\nextra\nlabel]\n\n' +
      '[ref extra label]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar resolves a definition whose label wraps across a nonblank line', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref label]\n\n' +
      '[ref\nlabel]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar does not merge reference labels across sibling list items', () => {
  const body = childBody({
    extraMarkers:
      '- [ref\n' +
      '- label]: https://github.com/kurone-kito/idd-skill/issues/12\n\n' +
      'Blocked by [Issue 12][ref label]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar resolves a shortcut reference link', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12]\n\n' +
      '[Issue 12]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar leaves an unresolved shortcut reference unchanged', () => {
  const body = childBody({
    extraMarkers: 'Blocked by [Issue #12]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar resolves a reference definition with a query string', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n' +
      '[ref]: https://github.com/kurone-kito/idd-skill/issues/12?tab=comments',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar resolves reference definitions with empty query or fragment suffixes', () => {
  for (const suffix of ['?', '#']) {
    const body = childBody({
      extraMarkers:
        'Blocked by [Issue 12][ref]\n\n' +
        `[ref]: https://github.com/kurone-kito/idd-skill/issues/12${suffix}`,
    });
    const report = auditAuthoredIssue(body, { shape: 'child' });
    const finding = report.findings.find(
      (entry) => entry.id === 'dependency-line-grammar',
    );
    assert.ok(finding, suffix);
    assert.equal(finding.result, 'fail', suffix);
  }
});

test('dependency-line-grammar decodes numeric character references in destinations', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n' +
      '[ref]: https://github.com/kurone-kito/idd-skill/issues/&#49;2',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar decodes named character references in destinations', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n' +
      '[ref]: https://github.com/kurone-kito/idd-skill&sol;issues&sol;12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar decodes backslash escapes in destinations', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n' +
      '[ref]: https\\://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar leaves reference labels with unescaped brackets unresolved', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref[x]\n\n' +
      '[ref[x]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar decodes character references and escapes in reference labels', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref&x]\n\n' +
      '[ref\\&amp;x]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar does not accept a second title as a definition continuation', () => {
  const body = childBody({
    extraMarkers:
      '[a]: https://example.com "first title"\n' +
      '"second title"\n' +
      '[ref]: https://github.com/kurone-kito/idd-skill/issues/12\n\n' +
      'Blocked by [Issue 12][ref]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar accepts escaped delimiters in continued titles', () => {
  const body = childBody({
    extraMarkers:
      '[a]: https://example.com\n' +
      '"title with \\" quote"\n' +
      '[ref]: https://github.com/kurone-kito/idd-skill/issues/12\n\n' +
      'Blocked by [Issue 12][ref]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar resolves a title that continues after its inline opener', () => {
  const body = childBody({
    extraMarkers:
      '[ref]: https://github.com/kurone-kito/idd-skill/issues/12 "first\n' +
      'second"\n\n' +
      'Blocked by [Issue 12][ref]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar ignores reference definitions whose labels exceed 999 characters', () => {
  const longLabel = 'x'.repeat(1000);
  const body = childBody({
    extraMarkers:
      `Blocked by [Issue 12][${longLabel}]\n\n` +
      `[${longLabel}]: https://github.com/kurone-kito/idd-skill/issues/12`,
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar does not resolve usages whose labels exceed 999 characters', () => {
  const longLabel = 'x'.repeat(1000);
  const body = childBody({
    extraMarkers:
      `Blocked by [${longLabel}][ref]\n\n` +
      '[ref]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar leaves unresolved and non-issue reference-style links unchanged', () => {
  for (const markerLine of [
    'Blocked by [Issue 12][missing]',
    'Blocked by [Issue 12][docs]',
  ]) {
    const definition = markerLine.endsWith('[docs]')
      ? '\n\n[docs]: https://example.com/docs/12'
      : '';
    const body = childBody({ extraMarkers: `${markerLine}${definition}` });
    const report = auditAuthoredIssue(body, { shape: 'child' });
    const finding = report.findings.find(
      (entry) => entry.id === 'dependency-line-grammar',
    );
    assert.ok(finding);
    assert.equal(finding.result, 'pass', markerLine);
  }
});

test('dependency-line-grammar ignores whitespace-only reference labels', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ ]\n\n' +
      '[ ]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar ignores reference definitions inside HTML comments', () => {
  const body = childBody({
    extraMarkers:
      '<!--\nBlocked by [Issue 12][ref]\n\n' +
      '[ref]: https://github.com/kurone-kito/idd-skill/issues/12\n-->',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar resolves definitions inside Markdown containers', () => {
  for (const definition of [
    '> [ref]: https://github.com/kurone-kito/idd-skill/issues/12',
    '- [ref]: https://github.com/kurone-kito/idd-skill/issues/12',
    '1. [ref]: https://github.com/kurone-kito/idd-skill/issues/12',
  ]) {
    const body = childBody({
      extraMarkers: `Blocked by [Issue 12][ref]\n\n${definition}`,
    });
    const report = auditAuthoredIssue(body, { shape: 'child' });
    const finding = report.findings.find(
      (entry) => entry.id === 'dependency-line-grammar',
    );
    assert.ok(finding, definition);
    assert.equal(finding.result, 'fail', definition);
  }
});

test('dependency-line-grammar does not resolve a definition across a blank paragraph', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n[ref]:\n\n' +
      'https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar resolves a definition with a nonblank continuation line', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n[ref]:\n  https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar does not resolve a definition that interrupts a paragraph', () => {
  const body = childBody({
    extraMarkers:
      'A paragraph is already open here.\n' +
      '[ref]: https://github.com/kurone-kito/idd-skill/issues/12\n\n' +
      'Blocked by [Issue 12][ref]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar keeps non-GitHub issue-shaped URLs unresolved', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n[ref]: https://example.com/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar does not let an ordered list starting at 2 interrupt a paragraph', () => {
  const body = childBody({
    extraMarkers:
      'A paragraph is already open here.\n' +
      '2. [ref]: https://github.com/kurone-kito/idd-skill/issues/12\n\n' +
      'Blocked by [Issue 12][ref]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar resolves a definition after a setext heading', () => {
  const body = childBody({
    extraMarkers:
      'Heading\n===\n[ref]: https://github.com/kurone-kito/idd-skill/issues/12\n\n' +
      'Blocked by [Issue 12][ref]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar resolves a definition after a tab-spaced list marker', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n-\t[ref]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar keeps an invalid bare destination unresolved', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n[ref]: https://github.com/kurone-kito/idd-skill/issues/12(',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar ignores definitions inside raw HTML blocks', () => {
  const body = childBody({
    extraMarkers:
      '<div>\n[ref]: https://github.com/kurone-kito/idd-skill/issues/12\n</div>\n\n' +
      'Blocked by [Issue 12][ref]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar ignores dependency mentions inside raw HTML blocks', () => {
  const body = childBody({
    extraMarkers: '<div>\nBlocked by #12\n</div>',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar keeps cross-repository references inside raw HTML aligned with Discover', () => {
  const body = childBody({
    extraMarkers: '<div>\nBlocked by acme/other-repo#12\n</div>',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar keeps comments nested inside opaque blocks masked', () => {
  for (const opaqueBody of [
    '<div>\n<!-- Blocked by #12 -->\n</div>',
    '```\n<!-- Blocked by #12 -->\n```',
  ]) {
    const body = childBody({ extraMarkers: opaqueBody });
    const report = auditAuthoredIssue(body, { shape: 'child' });
    const finding = report.findings.find(
      (entry) => entry.id === 'dependency-line-grammar',
    );
    assert.ok(finding, opaqueBody);
    assert.equal(finding.result, 'pass', opaqueBody);
  }
});

test('dependency-line-grammar keeps trailing junk from activating a definition', () => {
  for (const definition of [
    '[ref]: https://github.com/kurone-kito/idd-skill/issues/12 garbage',
    '[ref]: <https://github.com/kurone-kito/idd-skill/issues/12> garbage',
  ]) {
    const body = childBody({
      extraMarkers: `Blocked by [Issue 12][ref]\n\n${definition}`,
    });
    const report = auditAuthoredIssue(body, { shape: 'child' });
    const finding = report.findings.find(
      (entry) => entry.id === 'dependency-line-grammar',
    );
    assert.ok(finding, definition);
    assert.equal(finding.result, 'pass', definition);
  }
});

test('dependency-line-grammar resolves collapsed references through their visible label', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][]\n\n[Issue 12]: https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'fail');
});

test('dependency-line-grammar keeps a continuation in the same block container', () => {
  const activeBody = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n> [ref]:\n>   https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const escapedBody = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n> [ref]:\nhttps://github.com/kurone-kito/idd-skill/issues/12',
  });
  for (const [body, expected] of [
    [activeBody, 'fail'],
    [escapedBody, 'pass'],
  ] as const) {
    const report = auditAuthoredIssue(body, { shape: 'child' });
    const finding = report.findings.find(
      (entry) => entry.id === 'dependency-line-grammar',
    );
    assert.ok(finding);
    assert.equal(finding.result, expected);
  }
});

test('dependency-line-grammar does not continue a definition into a sibling list item', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by [Issue 12][ref]\n\n- [ref]:\n- https://github.com/kurone-kito/idd-skill/issues/12',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar recognizes short hyphen setext headings', () => {
  for (const underline of ['-', '--']) {
    const body = childBody({
      extraMarkers:
        `Heading\n${underline}\n[ref]: https://github.com/kurone-kito/idd-skill/issues/12\n\n` +
        'Blocked by [Issue 12][ref]',
    });
    const report = auditAuthoredIssue(body, { shape: 'child' });
    const finding = report.findings.find(
      (entry) => entry.id === 'dependency-line-grammar',
    );
    assert.ok(finding, underline);
    assert.equal(finding.result, 'fail', underline);
  }
});

test('dependency-line-grammar does not treat a bare setext underline as a block boundary without an open paragraph', () => {
  const body = childBody({
    extraMarkers:
      '=\n[ref]: https://github.com/kurone-kito/idd-skill/issues/12\n\n' +
      'Blocked by [Issue 12][ref]',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'dependency-line-grammar',
  );
  assert.ok(finding);
  assert.equal(finding.result, 'pass');
});

test('dependency-line-grammar fails on an angle-bracket autolink mention (final review round, CodeRabbit: "Blocked by <https://...#12>")', () => {
  const { report, finding, lineNumber } = dependencyLineGrammarFinding(
    'Blocked by <https://github.com/kurone-kito/idd-skill/issues/12>',
  );
  assert.equal(report.passed, false);
  assert.equal(finding.result, 'fail');
  assert.match(finding.detail, new RegExp(`line ${lineNumber}:`));
});

// --- candidate-files-not-empty (#3191) ---

test('candidate-files-not-empty fails for a child issue with no ## Candidate files heading at all', () => {
  const body = childBody({ candidateFiles: null });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'fail');
});

test('candidate-files-not-empty fails for a child issue whose ## Candidate files heading is present but parses to zero paths', () => {
  const body = childBody({ candidateFiles: [] });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'candidate-files-not-empty',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /zero paths/);
});

test('candidate-files-not-empty passes for a child issue with at least one real candidate path', () => {
  const report = auditAuthoredIssue(childBody(), { shape: 'child' });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'pass');
});

test('candidate-files-not-empty is not applicable to the orphan shape, even with zero candidate files', () => {
  const report = auditAuthoredIssue(orphanBody({ candidateFiles: [] }), {
    shape: 'orphan',
  });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'pass');
});

test('candidate-files-not-empty is not applicable to the roadmap shape, even with zero candidate files', () => {
  const report = auditAuthoredIssue(roadmapBody(), { shape: 'roadmap' });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'pass');
});

test('candidate-files-not-empty passes an empty-candidate-files child when an authoring-bucket: needs-decision marker is present', () => {
  const body = childBody({
    candidateFiles: [],
    extraMarkers: '<!-- idd-skill-authoring-bucket: needs-decision -->',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'pass');
});

test('candidate-files-not-empty passes an empty-candidate-files child when an authoring-bucket: blocked-by-human marker is present', () => {
  const body = childBody({
    candidateFiles: [],
    extraMarkers: '<!-- idd-skill-authoring-bucket: blocked-by-human -->',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'pass');
});

test('candidate-files-not-empty passes an empty-candidate-files child when the suitability score is 1', () => {
  const body = childBody({ candidateFiles: [], score: 1 });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'pass');
});

test('candidate-files-not-empty still fails an empty-candidate-files child at suitability score 2 (no exemption)', () => {
  const body = childBody({ candidateFiles: [], score: 2 });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'fail');
});

test('candidate-files-not-empty is not applicable under --expect-bucket (bucket-shape audit)', () => {
  const body = childBody({ candidateFiles: [] });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    expectedAuthoringBucket: 'needs-decision',
  });
  assert.equal(findingResult(report, 'candidate-files-not-empty'), 'pass');
});

// --- effort-candidate-file-limit (#4130) ---

function candidatePaths(count: number): string[] {
  return Array.from(
    { length: count },
    (_, index) => `\`src/scripts/example-${index + 1}.mts\``,
  );
}

function effortLimitResult(
  body: string,
  options: Partial<Parameters<typeof auditAuthoredIssue>[1]> = {},
): 'pass' | 'fail' {
  return findingResult(
    auditAuthoredIssue(body, { shape: 'child', ...options }),
    'effort-candidate-file-limit',
  );
}

test('effort-candidate-file-limit passes an S child with 3 candidate files and fails it with 4', () => {
  const within = childBody({ effort: 'S', candidateFiles: candidatePaths(3) });
  const over = childBody({ effort: 'S', candidateFiles: candidatePaths(4) });
  assert.equal(effortLimitResult(within), 'pass');
  assert.equal(effortLimitResult(over), 'fail');
  // The fixture's own effort footer stays coherent, so only the new rule fails.
  assert.equal(
    findingResult(
      auditAuthoredIssue(over, { shape: 'child' }),
      'effort-visible-line-agreement',
    ),
    'pass',
  );
});

test('effort-candidate-file-limit passes an M child with 8 candidate files and fails it with 9', () => {
  assert.equal(
    effortLimitResult(
      childBody({ effort: 'M', candidateFiles: candidatePaths(8) }),
    ),
    'pass',
  );
  const report = auditAuthoredIssue(
    childBody({ effort: 'M', candidateFiles: candidatePaths(9) }),
    { shape: 'child' },
  );
  const finding = report.findings.find(
    (entry) => entry.id === 'effort-candidate-file-limit',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(
    finding?.detail ?? '',
    /9 candidate files exceeds the limit of 8/,
  );
  assert.equal(report.passed, false);
});

test('effort-candidate-file-limit passes an over-limit M child that carries a Split out of line', () => {
  for (const line of [
    'Split out of #12.',
    '- Split out of kurone-kito/idd-skill#12',
    '_Split out of #12_',
    '**Split out of #12**',
    '1. Split out of #12',
    '> Split out of #12',
    '**Split out of #12.**',
    '_Split out of #12._',
  ]) {
    const body = childBody({
      effort: 'M',
      candidateFiles: candidatePaths(9),
      extraMarkers: line,
    });
    assert.equal(effortLimitResult(body), 'pass', line);
  }
  assert.equal(
    effortLimitResult(
      childBody({
        effort: 'S',
        candidateFiles: candidatePaths(4),
        extraMarkers: 'Split out of #12',
      }),
    ),
    'pass',
  );
});

test('effort-candidate-file-limit still checks a human-bucket child audited without --expect-bucket', () => {
  const body = childBody({
    effort: 'S',
    candidateFiles: candidatePaths(4),
    extraMarkers: '<!-- idd-skill-authoring-bucket: needs-decision -->',
  });
  assert.equal(effortLimitResult(body), 'fail');
});

test('effort-candidate-file-limit ignores a Split out of mention in code, an HTML comment, mid-sentence, or without a real number', () => {
  for (const line of [
    '```text\nSplit out of #12\n```',
    '`Split out of #12`',
    '<!-- Split out of #12 -->',
    'This draft was Split out of #12 earlier.',
    'Split out of #<n>',
    'Split out of #12a',
    'Split out of #12_foo',
    'Split out of #12-foo',
    'Split out of #12/3',
    'Split out of #12.5',
    'Split out of #0',
    'Split out of #012',
    'Split out of owner/repo#0',
  ]) {
    const body = childBody({
      effort: 'M',
      candidateFiles: candidatePaths(9),
      extraMarkers: line,
    });
    assert.equal(effortLimitResult(body), 'fail', line);
  }
});

test('effort-candidate-file-limit does not check an L child, a child with no effort footer, or a bucket audit, but checks an S orphan', () => {
  assert.equal(
    effortLimitResult(
      childBody({ effort: 'L', candidateFiles: candidatePaths(12) }),
    ),
    'pass',
  );
  assert.equal(
    effortLimitResult(childBody({ candidateFiles: candidatePaths(12) })),
    'pass',
  );
  assert.equal(
    effortLimitResult(
      childBody({ effort: 'S', candidateFiles: candidatePaths(12) }),
      { shape: 'orphan' },
    ),
    'fail',
  );
  assert.equal(
    effortLimitResult(
      childBody({ effort: 'S', candidateFiles: candidatePaths(12) }),
      { expectedAuthoringBucket: 'needs-decision' },
    ),
    'pass',
  );
});

// --- effort-candidate-file-limit on the orphan shape (#4434): one case per
// row of the gate-rule verdict table in the issue body ---

function orphanEffortResult(
  body: string,
  options: Partial<Parameters<typeof auditAuthoredIssue>[1]> = {},
): 'pass' | 'fail' {
  return effortLimitResult(body, { shape: 'orphan', ...options });
}

test('effort-candidate-file-limit passes an orphan at the S and M limits and fails one past them (#4434)', () => {
  assert.equal(
    orphanEffortResult(
      orphanBody({ effort: 'S', candidateFiles: candidatePaths(3) }),
    ),
    'pass',
  );
  assert.equal(
    orphanEffortResult(
      orphanBody({ effort: 'S', candidateFiles: candidatePaths(4) }),
    ),
    'fail',
  );
  assert.equal(
    orphanEffortResult(
      orphanBody({ effort: 'M', candidateFiles: candidatePaths(8) }),
    ),
    'pass',
  );
  assert.equal(
    orphanEffortResult(
      orphanBody({ effort: 'M', candidateFiles: candidatePaths(9) }),
    ),
    'fail',
  );
});

test('effort-candidate-file-limit passes an S or M orphan with one candidate path (#4434)', () => {
  for (const effort of ['S', 'M']) {
    assert.equal(
      orphanEffortResult(
        orphanBody({ effort, candidateFiles: candidatePaths(1) }),
      ),
      'pass',
      effort,
    );
  }
});

test('effort-candidate-file-limit does not check an L orphan, with or without a section (#4434)', () => {
  assert.equal(
    orphanEffortResult(
      orphanBody({ effort: 'L', candidateFiles: candidatePaths(20) }),
    ),
    'pass',
  );
  assert.equal(
    orphanEffortResult(orphanBody({ effort: 'L', candidateFiles: null })),
    'pass',
  );
  assert.equal(
    orphanEffortResult(orphanBody({ effort: 'L', candidateFiles: [] })),
    'pass',
  );
});

test('effort-candidate-file-limit fails an S or M orphan whose section is missing or has zero paths (#4434)', () => {
  for (const effort of ['S', 'M']) {
    assert.equal(
      orphanEffortResult(orphanBody({ effort, candidateFiles: null })),
      'fail',
      `${effort} without a section`,
    );
    assert.equal(
      orphanEffortResult(orphanBody({ effort, candidateFiles: [] })),
      'fail',
      `${effort} with zero paths`,
    );
  }
});

test('effort-candidate-file-limit exempts no human bucket or score-1 orphan from the section requirement (#4434)', () => {
  const cases: [string, string][] = [
    [
      'needs-decision marker',
      withAuthoringBucket(
        orphanBody({ effort: 'S', candidateFiles: null }),
        'needs-decision',
      ),
    ],
    [
      'blocked-by-human marker',
      withAuthoringBucket(
        orphanBody({ effort: 'S', candidateFiles: [] }),
        'blocked-by-human',
      ),
    ],
    [
      'suitability score 1',
      orphanBody({ effort: 'M', candidateFiles: null, score: 1 }),
    ],
  ];
  for (const [label, body] of cases) {
    assert.equal(orphanEffortResult(body), 'fail', label);
  }
});

test('effort-candidate-file-limit fails an S or M orphan with no section even with a Split out of line (#4434)', () => {
  for (const candidateFiles of [null, []]) {
    const body = `${orphanBody({ effort: 'S', candidateFiles })}\n\nSplit out of #12\n`;
    assert.equal(orphanEffortResult(body), 'fail');
  }
});

test('effort-candidate-file-limit exempts an over-limit M orphan with a Split out of line and a section (#4434)', () => {
  const body = `${orphanBody({ effort: 'M', candidateFiles: candidatePaths(9) })}\n\nSplit out of #12\n`;
  assert.equal(orphanEffortResult(body), 'pass');
});

test('effort-candidate-file-limit fails an over-limit M orphan routed to a human bucket, unlike a bucket audit (#4434)', () => {
  const body = withAuthoringBucket(
    orphanBody({ effort: 'M', candidateFiles: candidatePaths(9) }),
    'needs-decision',
  );
  assert.equal(orphanEffortResult(body), 'fail');
  assert.equal(
    orphanEffortResult(body, { expectedAuthoringBucket: 'needs-decision' }),
    'pass',
  );
});

test('effort-candidate-file-limit is not applicable to an S or M orphan bucket audit, even with no section (#4434)', () => {
  for (const candidateFiles of [null, []]) {
    assert.equal(
      orphanEffortResult(orphanBody({ effort: 'S', candidateFiles }), {
        expectedAuthoringBucket: 'needs-decision',
      }),
      'pass',
    );
  }
  assert.equal(
    orphanEffortResult(
      orphanBody({ effort: 'M', candidateFiles: candidatePaths(9) }),
      { expectedAuthoringBucket: 'needs-decision' },
    ),
    'pass',
  );
});

test('effort-candidate-file-limit is not applicable to an orphan with no coherent effort marker (#4434)', () => {
  assert.equal(
    orphanEffortResult(
      orphanBody({ includeEffort: false, candidateFiles: null }),
    ),
    'pass',
  );
  assert.equal(
    orphanEffortResult(orphanBody({ effort: 'X', candidateFiles: null })),
    'pass',
  );
});

test('effort-candidate-file-limit is not applicable to a roadmap body at any count (#4434)', () => {
  const body = `${roadmapBody()}\n\n${effortFooter('S')}`;
  assert.equal(effortLimitResult(body, { shape: 'roadmap' }), 'pass');
});

test('effort-candidate-file-limit passes a child with S or M and no section or zero paths, as candidate-files-not-empty fails it (#4434)', () => {
  for (const candidateFiles of [null, []]) {
    for (const effort of ['S', 'M']) {
      const report = auditAuthoredIssue(childBody({ effort, candidateFiles }), {
        shape: 'child',
      });
      assert.equal(
        findingResult(report, 'effort-candidate-file-limit'),
        'pass',
        effort,
      );
      assert.equal(
        findingResult(report, 'candidate-files-not-empty'),
        'fail',
        effort,
      );
    }
  }
});

test('effort-candidate-file-limit and candidate-files-not-empty both pass a child routed to a human bucket or scored 1 (#4434)', () => {
  const cases: string[] = [
    childBody({
      effort: 'S',
      candidateFiles: null,
      extraMarkers: '<!-- idd-skill-authoring-bucket: needs-decision -->',
    }),
    childBody({
      effort: 'M',
      candidateFiles: [],
      extraMarkers: '<!-- idd-skill-authoring-bucket: blocked-by-human -->',
    }),
    childBody({ effort: 'S', candidateFiles: null, score: 1 }),
  ];
  for (const body of cases) {
    const report = auditAuthoredIssue(body, { shape: 'child' });
    assert.equal(findingResult(report, 'effort-candidate-file-limit'), 'pass');
    assert.equal(findingResult(report, 'candidate-files-not-empty'), 'pass');
  }
});

// --- required-edit-candidate-files (#4932): advisory, warning-severity only ---

const REQUIRED_EDIT_ID = 'required-edit-candidate-files';

/** Place the given lines under the fixture's `## Proposed change` text. */
function withRequiredEdit(body: string, ...lines: string[]): string {
  const anchorText = body.includes('Implement the task.')
    ? 'Implement the task.'
    : 'Do the thing.';
  return body.replace(anchorText, `${anchorText}\n\n${lines.join('\n')}`);
}

function requiredEditAudit(
  body: string,
  options: Partial<Parameters<typeof auditAuthoredIssue>[1]> = {},
) {
  const report = auditAuthoredIssue(body, { shape: 'child', ...options });
  const finding = report.findings.find(
    (entry) => entry.id === REQUIRED_EDIT_ID,
  );
  assert.ok(finding, `expected a finding with id ${REQUIRED_EDIT_ID}`);
  return { report, finding };
}

function assertNoRequiredEditWarning(
  body: string,
  options: Partial<Parameters<typeof auditAuthoredIssue>[1]> = {},
  label = '',
): void {
  const { finding } = requiredEditAudit(body, options);
  assert.equal(finding.result, 'pass', label);
  assert.equal(finding.severity, undefined, `${label}: ${finding.detail}`);
}

test('required-edit-candidate-files warns, and the audit still passes, when a required edit is missing from the candidate list (#4932)', () => {
  const bullet = '- Required edit: `src/example.mts`';
  for (const [shape, body] of [
    ['child', childBody()],
    ['orphan', orphanBody()],
  ] as const) {
    const { report, finding } = requiredEditAudit(
      withRequiredEdit(body, bullet),
      { shape },
    );
    assert.equal(finding.result, 'pass', shape);
    assert.equal(finding.severity, 'warning', shape);
    assert.match(finding.detail, /`src\/example\.mts`/u, shape);
    assert.equal(report.passed, true, shape);
  }
});

test('required-edit-candidate-files does not warn when the required edit is listed (#4932)', () => {
  for (const [shape, body] of [
    ['child', childBody({ candidateFiles: ['`src/example.mts`'] })],
    ['orphan', orphanBody({ candidateFiles: ['`src/example.mts`'] })],
  ] as const) {
    const { report, finding } = requiredEditAudit(
      withRequiredEdit(body, '- Required edit: `src/example.mts`'),
      { shape },
    );
    assert.equal(finding.result, 'pass', shape);
    assert.equal(finding.severity, undefined, shape);
    assert.equal(report.passed, true, shape);
  }
});

test('required-edit-candidate-files does not warn on a path mentioned only in prose (#4932)', () => {
  const body = withRequiredEdit(
    childBody(),
    'Also change `src/example.mts` so the helper reads it.',
    '',
    '- Update `src/example.mts` as part of this change.',
  );
  const { report, finding } = requiredEditAudit(body);
  assert.equal(finding.result, 'pass');
  assert.equal(finding.severity, undefined);
  assert.equal(report.passed, true);
});

test('required-edit-candidate-files does not warn when the body has no Required edit bullet at all (#4932)', () => {
  assertNoRequiredEditWarning(childBody());
  assertNoRequiredEditWarning(orphanBody(), { shape: 'orphan' });
});

test('required-edit-candidate-files reads a wrapped, nested, tab-indented, or CRLF bullet (#4932)', () => {
  const cases: [string, string][] = [
    [
      'path on a continuation line',
      withRequiredEdit(childBody(), '- Required edit:\n  `src/example.mts`'),
    ],
    [
      'prose before the path on a wrapped bullet',
      withRequiredEdit(
        childBody(),
        '- Required edit: change the parser in\n  `src/example.mts` and nothing else',
      ),
    ],
    [
      'a nested bullet',
      withRequiredEdit(
        childBody(),
        '- Parent bullet\n  - Required edit: `src/example.mts`',
      ),
    ],
    [
      'a tab-indented nested bullet',
      withRequiredEdit(
        childBody(),
        '- Parent bullet\n\t- Required edit: `src/example.mts`',
      ),
    ],
    [
      'a nested bullet indented with spaces and a tab',
      withRequiredEdit(
        childBody(),
        '- Parent bullet\n  \t- Required edit: `src/example.mts`',
      ),
    ],
    [
      'a star marker',
      withRequiredEdit(childBody(), '* Required edit: `src/example.mts`'),
    ],
    [
      'a plus marker',
      withRequiredEdit(childBody(), '+ Required edit: `src/example.mts`'),
    ],
    [
      'CRLF line endings',
      withRequiredEdit(
        childBody(),
        '- Required edit:\n  `src/example.mts`',
      ).replaceAll('\n', '\r\n'),
    ],
  ];
  for (const [label, body] of cases) {
    const { finding } = requiredEditAudit(body);
    assert.equal(finding.severity, 'warning', label);
    assert.match(finding.detail, /`src\/example\.mts`/u, label);
  }
});

test('required-edit-candidate-files stops a bullet at its blank line, next item, or heading (#4932)', () => {
  for (const body of [
    withRequiredEdit(
      childBody(),
      '- Required edit: the parser',
      '',
      'See `src/example.mts` for context.',
    ),
    withRequiredEdit(
      childBody(),
      '- Required edit: the parser',
      '- Related file: `src/example.mts`',
    ),
    withRequiredEdit(
      childBody(),
      '- Required edit: the parser',
      '### Notes `src/example.mts`',
    ),
  ]) {
    assertNoRequiredEditWarning(body);
  }
});

test('required-edit-candidate-files names every missing path once, in first-seen order, spelled as written (#4932)', () => {
  const body = withRequiredEdit(
    childBody({ candidateFiles: ['`src/listed.mts`'] }),
    '- Required edit: `src/b.mts`',
    '- Required edit: `src/listed.mts`',
    '- Required edit: `src/a.mts`',
    '- Required edit: `src/b.mts`',
    '- Required edit: `./src/b.mts`',
  );
  const { report, finding } = requiredEditAudit(body);
  assert.equal(finding.severity, 'warning');
  assert.match(
    finding.detail,
    /missing from ## Candidate files: `src\/b\.mts`, `src\/a\.mts`;/u,
  );
  assert.ok(!finding.detail.includes('src/listed.mts'), finding.detail);
  assert.equal(finding.detail.match(/src\/b\.mts/gu)?.length, 1);
  assert.equal(report.passed, true);
});

test('required-edit-candidate-files compares by contention key, so a mirror or ./ spelling counts as listed (#4932)', () => {
  const cases: [string, string][] = [
    ['`docs/example.md`', 'idd-template/docs/example.md'],
    ['`idd-template/docs/example.md`', 'docs/example.md'],
    ['`src/example.mts`', './src/example.mts'],
    [
      '`idd-template/.github/instructions/idd-example.instructions.md`',
      '.github/instructions/idd-example.instructions.md',
    ],
  ];
  for (const [listed, required] of cases) {
    assertNoRequiredEditWarning(
      withRequiredEdit(
        childBody({ candidateFiles: [listed] }),
        `- Required edit: \`${required}\``,
      ),
      {},
      `${listed} vs ${required}`,
    );
  }
});

test('required-edit-candidate-files warns for every required edit when there is no candidate section (#4932)', () => {
  const body = withRequiredEdit(
    childBody({ candidateFiles: null }),
    '- Required edit: `src/example.mts`',
  );
  const { finding } = requiredEditAudit(body);
  assert.equal(finding.severity, 'warning');
});

test('required-edit-candidate-files ignores a bullet quoted in a fence, a comment, or indented code (#4932)', () => {
  const bullet = '- Required edit: `src/example.mts`';
  for (const [label, lines] of [
    ['fence', ['```md', bullet, '```']],
    ['tilde fence', ['~~~md', bullet, '~~~']],
    ['multi-line comment', ['<!--', bullet, '-->']],
    ['indented code', ['', `    ${bullet}`]],
  ] as const) {
    assertNoRequiredEditWarning(
      withRequiredEdit(childBody(), ...lines),
      {},
      label,
    );
  }
});

test('required-edit-candidate-files recognizes only the literal bullet prefix (#4932)', () => {
  for (const line of [
    'Required edit: `src/example.mts`',
    '- required edit: `src/example.mts`',
    '- **Required edit:** `src/example.mts`',
    '- _Required edit:_ `src/example.mts`',
    '- Required Edit: `src/example.mts`',
    '- Required edit - `src/example.mts`',
    '- Required edits: `src/example.mts`',
    '1. Required edit: `src/example.mts`',
    '- [ ] Required edit: `src/example.mts`',
    '> - Required edit: `src/example.mts`',
    '- Note. Required edit: `src/example.mts`',
  ]) {
    assertNoRequiredEditWarning(withRequiredEdit(childBody(), line), {}, line);
  }
});

test('required-edit-candidate-files reads the first path-like span of a bullet and skips a bullet with none (#4932)', () => {
  assertNoRequiredEditWarning(
    withRequiredEdit(childBody(), '- Required edit: the parser'),
  );
  assertNoRequiredEditWarning(
    withRequiredEdit(childBody(), '- Required edit: add `thing` to the parser'),
  );
  const first = requiredEditAudit(
    withRequiredEdit(
      childBody(),
      '- Required edit: add `thing` to `src/a.mts`, then `src/b.mts`',
    ),
  ).finding;
  assert.equal(first.severity, 'warning');
  assert.match(first.detail, /`src\/a\.mts`;/u);
  assert.ok(!first.detail.includes('src/b.mts'), first.detail);
});

test('required-edit-candidate-files never adds the path to the effort count (#4932)', () => {
  const body = withRequiredEdit(
    childBody({ effort: 'S', candidateFiles: candidatePaths(3) }),
    '- Required edit: `src/example.mts`',
  );
  const { report, finding } = requiredEditAudit(body);
  assert.equal(finding.severity, 'warning');
  assert.equal(findingResult(report, 'effort-candidate-file-limit'), 'pass');
  assert.equal(report.passed, true);
});

test('required-edit-candidate-files is not applicable to a roadmap or a bucket audit (#4932)', () => {
  const bullet = '- Required edit: `src/example.mts`';
  assertNoRequiredEditWarning(
    roadmapBody().replace(
      'Ship the initiative.',
      `Ship the initiative.\n\n${bullet}`,
    ),
    { shape: 'roadmap' },
    'roadmap',
  );
  const bucket = requiredEditAudit(withRequiredEdit(childBody(), bullet), {
    expectedAuthoringBucket: 'needs-decision',
  }).finding;
  assert.equal(bucket.result, 'pass');
  assert.equal(bucket.severity, undefined);
  assert.match(bucket.detail, /not applicable/u);
});

test('the compiled CLI surfaces the required-edit warning and still exits 0 (#4932)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-required-edit-'));
  try {
    const bodyPath = join(tempRoot, 'draft.md');
    writeFileSync(
      bodyPath,
      withRequiredEdit(childBody(), '- Required edit: `src/example.mts`'),
    );
    const args = [
      '--shape',
      'child',
      '--title',
      'Add a sample child feature',
      '--body-file',
      bodyPath,
      '--marker-prefix',
      'idd-skill',
    ];
    const json = runCliRaw(args);
    assert.equal(json.status, 0, json.stderr);
    const report = JSON.parse(json.stdout) as {
      passed: boolean;
      findings: { id: string; severity?: string; detail: string }[];
    };
    assert.equal(report.passed, true);
    const finding = report.findings.find(
      (entry) => entry.id === REQUIRED_EDIT_ID,
    );
    assert.equal(finding?.severity, 'warning');
    assert.match(finding?.detail ?? '', /`src\/example\.mts`/u);
    const table = runCliRaw([...args, '--format', 'table']);
    assert.equal(table.status, 0, table.stderr);
    assert.match(
      table.stdout,
      /required-edit-candidate-files\tpass\twarning\t/u,
    );
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

function effortLReadyResult(
  body: string,
  options: Partial<Parameters<typeof auditAuthoredIssue>[1]> = {},
): { result: 'pass' | 'fail'; detail: string } {
  const finding = auditAuthoredIssue(body, {
    shape: 'orphan',
    ...options,
  }).findings.find((entry) => entry.id === 'effort-l-ready');
  assert.ok(finding, 'expected an effort-l-ready finding');
  return { result: finding.result, detail: finding.detail };
}

const EFFORT_L_REFUSED_DETAIL =
  'effort L cannot be ready while autopilotSuitability.effortL is refuse; split it into S or M issues, or publish it as needs-decision';

test('effort-l-ready fails an orphan L body under the refuse policy (#4198)', () => {
  assert.deepEqual(
    effortLReadyResult(orphanBody({ effort: 'L' }), {
      effortLPolicy: 'refuse',
    }),
    { result: 'fail', detail: EFFORT_L_REFUSED_DETAIL },
  );
});

test('effort-l-ready passes the same L body under the allow policy or with the option omitted (#4198)', () => {
  const body = orphanBody({ effort: 'L' });
  assert.equal(
    effortLReadyResult(body, { effortLPolicy: 'allow' }).result,
    'pass',
  );
  assert.equal(effortLReadyResult(body).result, 'pass');
});

test('effort-l-ready passes an L child routed to a human bucket under the refuse policy (#4198)', () => {
  const needsDecision = childBody({
    effort: 'L',
    extraMarkers: '<!-- idd-skill-authoring-bucket: needs-decision -->',
  });
  assert.equal(
    effortLReadyResult(needsDecision, {
      shape: 'child',
      effortLPolicy: 'refuse',
    }).result,
    'pass',
  );
  const suitabilityOne = childBody({ effort: 'L', score: 1 });
  assert.equal(
    effortLReadyResult(suitabilityOne, {
      shape: 'child',
      effortLPolicy: 'refuse',
    }).result,
    'pass',
  );
});

test('effort-l-ready fails an L child with suitability 4 and no bucket marker under the refuse policy (#4198)', () => {
  assert.equal(
    effortLReadyResult(childBody({ effort: 'L', score: 4 }), {
      shape: 'child',
      effortLPolicy: 'refuse',
    }).result,
    'fail',
  );
});

test('effort-l-ready is not applicable to a roadmap, a bucket audit, or a body without a coherent L marker (#4198)', () => {
  const roadmap = effortLReadyResult(
    [roadmapBody(), effortFooter('L')].join('\n\n'),
    { shape: 'roadmap', effortLPolicy: 'refuse' },
  );
  assert.equal(roadmap.result, 'pass');
  assert.match(roadmap.detail, /not applicable/);

  const bucketAudit = effortLReadyResult(orphanBody({ effort: 'L' }), {
    effortLPolicy: 'refuse',
    expectedAuthoringBucket: 'needs-decision',
  });
  assert.equal(bucketAudit.result, 'pass');
  assert.match(bucketAudit.detail, /not applicable/);

  assert.equal(
    effortLReadyResult(orphanBody({ includeEffort: false }), {
      effortLPolicy: 'refuse',
    }).result,
    'pass',
  );
});

test('effort-l-ready passes orphan S and M bodies under the refuse policy (#4198)', () => {
  for (const effort of ['S', 'M']) {
    assert.equal(
      effortLReadyResult(orphanBody({ effort }), {
        effortLPolicy: 'refuse',
      }).result,
      'pass',
      `effort ${effort}`,
    );
  }
});

test('effort-l-ready fails an L body when --config could not be read, whatever effortLPolicy holds (#4282)', () => {
  const unreadablePath = '/repo/config/missing.json';
  const omitted = effortLReadyResult(orphanBody({ effort: 'L' }), {
    unreadableConfigPath: unreadablePath,
  });
  assert.equal(omitted.result, 'fail');
  assert.ok(
    omitted.detail.includes(`--config ${unreadablePath} could not be read`),
    omitted.detail,
  );
  assert.equal(
    effortLReadyResult(orphanBody({ effort: 'L' }), {
      effortLPolicy: 'allow',
      unreadableConfigPath: unreadablePath,
    }).result,
    'fail',
  );
  assert.equal(
    effortLReadyResult(orphanBody({ effort: 'L' }), {
      effortLPolicy: 'refuse',
      unreadableConfigPath: unreadablePath,
    }).result,
    'fail',
  );
});

test('effort-l-ready keeps its unreadable-config exemptions for S, M, human-bucket, and no-marker bodies (#4282)', () => {
  const unreadable = { unreadableConfigPath: '/repo/config/missing.json' };
  for (const effort of ['S', 'M']) {
    assert.equal(
      effortLReadyResult(orphanBody({ effort }), unreadable).result,
      'pass',
      `effort ${effort}`,
    );
  }
  assert.equal(
    effortLReadyResult(
      childBody({
        effort: 'L',
        extraMarkers: '<!-- idd-skill-authoring-bucket: needs-decision -->',
      }),
      { ...unreadable, shape: 'child' },
    ).result,
    'pass',
  );
  assert.equal(
    effortLReadyResult(orphanBody({ includeEffort: false }), unreadable).result,
    'pass',
  );
});

test('effort-l-ready is unchanged when no --config path was unreadable (#4282)', () => {
  assert.equal(
    effortLReadyResult(orphanBody({ effort: 'L' }), {
      effortLPolicy: 'allow',
    }).result,
    'pass',
  );
  assert.equal(effortLReadyResult(orphanBody({ effort: 'L' })).result, 'pass');
});

test('effort-candidate-file-limit values match the contract threshold table (single source)', () => {
  const contract = readFileSync(
    join(REPO_ROOT, 'skills/issue-authoring/references/contract.md'),
    'utf8',
  );
  const anchor = contract.indexOf('**Over-scope split threshold.**');
  assert.ok(anchor >= 0, 'contract.md is missing the threshold paragraph');
  const lines = contract.slice(anchor).split('\n');
  const tableStart = lines.findIndex((line) =>
    line.trimStart().startsWith('|'),
  );
  assert.ok(tableStart >= 0, 'contract.md is missing the threshold table');
  const rows: Record<string, string> = {};
  for (const line of lines.slice(tableStart + 2)) {
    if (!line.trimStart().startsWith('|')) {
      break;
    }
    const cells = line
      .split('|')
      .slice(1, -1)
      .map((cell) => cell.replace(/[`*]/g, '').trim());
    rows[cells[0]] = cells[1];
  }
  assert.deepEqual(Object.keys(rows).sort(), ['L', 'M', 'S']);
  assert.equal(rows.L, 'not checked');
  assert.deepEqual(
    { S: Number(rows.S), M: Number(rows.M) },
    { ...EFFORT_CANDIDATE_FILE_LIMITS },
  );
});

// --- suitability-visible-line-agreement ---

test('suitability-visible-line-agreement fails on a visible/hidden mismatch', () => {
  const body = orphanBody({ includeEffort: false }).replace(
    '_Autopilot suitability: 4 / 5',
    '_Autopilot suitability: 5 / 5',
  );
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(
    findingResult(report, 'suitability-visible-line-agreement'),
    'fail',
  );
});

test('suitability-visible-line-agreement passes when the visible line agrees', () => {
  const report = auditAuthoredIssue(orphanBody(), { shape: 'orphan' });
  assert.equal(
    findingResult(report, 'suitability-visible-line-agreement'),
    'pass',
  );
});

test('suitability-visible-line-agreement is not satisfied by a stray line elsewhere in the body', () => {
  // A visible-line-shaped string earlier in the body (e.g. a pasted
  // example/template) must not satisfy the check for a footer whose own
  // real visible line, immediately before the marker, is missing.
  const body = [
    'Example footer for reference:',
    '',
    '_Autopilot suitability: 2 / 5 -- higher is more autopilot-suitable;',
    'below the configured floor is human-oriented._',
    '',
    orphanBody({ includeEffort: false }).replace(
      '_Autopilot suitability: 4 / 5 -- higher is more autopilot-suitable;\nbelow the configured floor is human-oriented._\n\n',
      '',
    ),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'suitability-visible-line-agreement',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /missing or unparsable/);
});

// --- effort-visible-line-agreement ---

test('effort-visible-line-agreement is not applicable when no effort footer is present', () => {
  const report = auditAuthoredIssue(orphanBody({ includeEffort: false }), {
    shape: 'orphan',
  });
  assert.equal(findingResult(report, 'effort-visible-line-agreement'), 'pass');
});

test('effort-visible-line-agreement fails on a visible/hidden mismatch', () => {
  const body = orphanBody({ effort: 'M' }).replace('_Effort: M', '_Effort: L');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  assert.equal(findingResult(report, 'effort-visible-line-agreement'), 'fail');
});

test('effort-visible-line-agreement passes when the visible line agrees', () => {
  const report = auditAuthoredIssue(orphanBody({ effort: 'L' }), {
    shape: 'orphan',
  });
  assert.equal(findingResult(report, 'effort-visible-line-agreement'), 'pass');
});

test('effort-visible-line-agreement is not satisfied by a stray line elsewhere in the body', () => {
  const body = [
    'Example footer for reference:',
    '',
    '_Effort: S -- author-estimated size; a soft autopilot',
    'selection tie-breaker only._',
    '',
    orphanBody({ effort: 'M' }).replace(
      '_Effort: M -- author-estimated size; a soft autopilot\nselection tie-breaker only._\n\n',
      '',
    ),
  ].join('\n');
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'effort-visible-line-agreement',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /missing or unparsable/);
});

test('effort-visible-line-agreement fails on a value-less effort marker instead of passing as absent', () => {
  // parseEffortMarker requires a value token, so a marker missing its
  // value entirely reads as "not present" from that field alone — but it
  // is not genuinely absent, so it must not be waved through as "no
  // effort footer (optional)".
  const body = orphanBody({ includeEffort: false }).replace(
    /(<!-- idd-skill-autopilot-suitability: 4 -->)/,
    '$1\n\n<!-- idd-skill-effort: -->',
  );
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'effort-visible-line-agreement',
  );
  assert.equal(finding?.result, 'fail');
  assert.doesNotMatch(finding?.detail ?? '', /not applicable/);
});

test('effort-visible-line-agreement fails when a well-formed marker is accompanied by a valueless one', () => {
  // A well-formed effort marker plus an extra valueless one must still
  // fail: parseEffortMarker silently ignores the valueless occurrence and
  // resolves a coherent value from the good one, so without an explicit
  // occurrence-count check this could pass by coincidence of which
  // occurrence lastParagraphBeforeMarker happens to land on.
  const body = orphanBody({ effort: 'M' }).replace(
    '<!-- idd-skill-effort: M -->',
    '<!-- idd-skill-effort: M -->\n\n<!-- idd-skill-effort: -->',
  );
  const report = auditAuthoredIssue(body, { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'effort-visible-line-agreement',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /found 2/);
});

// --- prose-dependency (advisory, warning-severity only) ---

test('prose-dependency warns on coordination language with an unencoded reference', () => {
  const body = childBody({
    extraMarkers:
      'Before merging this, confirm PR #1391 already lands the base change.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
  assert.equal(report.passed, true);
});

test('prose-dependency does not warn on a plain breadcrumb reference', () => {
  const body = childBody({ extraMarkers: 'Refs #1391 for background.' });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.result, 'pass');
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a cross-repo shorthand reference', () => {
  // Regression test for a real false-positive risk: `owner/repo#123` is a
  // cross-repo reference that cannot be encoded via this repository's local
  // `Blocked by` / `Depends on` markers, so the bare-`#` alternative must not
  // match the trailing `#123` merely because it is preceded by a word
  // character (the repo-name slug) rather than treating it as a local
  // reference.
  const body = childBody({
    extraMarkers:
      'Before starting this, confirm kurone-kito/other-repo#123 has shipped.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('#3284 review fix: prose-dependency does not warn on a same-repo qualified Blocked by encoding when currentRepo is supplied', () => {
  // checkProseOnlyDependency already received its own `currentRepo`
  // parameter but never forwarded it into
  // extractBlockedByIssueNumbers/extractDependencyIssueNumbers, so a
  // same-repo qualified `Blocked by owner/repo#N` line was not recognized
  // as an existing dependency encoding and could still trigger this
  // advisory. Pin both directions: warns without `currentRepo` (proving
  // the forward is load-bearing, not a no-op), and does not warn with it.
  const body = childBody({
    extraMarkers:
      'Blocked by kurone-kito/idd-skill#1391\n\nOnce #1391 merges, this can start.',
  });

  const withoutRepo = auditAuthoredIssue(body, { shape: 'child' });
  const findingWithoutRepo = withoutRepo.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(findingWithoutRepo, 'prose-dependency finding should be present');
  assert.equal(findingWithoutRepo.severity, 'warning');

  const withRepo = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const findingWithRepo = withRepo.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(findingWithRepo, 'prose-dependency finding should be present');
  assert.equal(findingWithRepo.severity, undefined);
});

test('prose-dependency does not warn when the reference already has a Blocked by encoding', () => {
  const body = childBody({
    extraMarkers: 'Blocked by #1391\n\nOnce #1391 merges, this can start.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn when a Blocked by encoding is preceded by inline code on the same line, right after a blank line (#3281 review, CodeRabbit)', () => {
  // maskMarkdownForScan replaces an inline code span (backticks and
  // content) with spaces, preserving position -- masking the SAME
  // already-masked text a second time can then read those replacement
  // spaces as a fresh top-level indented code block, since a >=4-space
  // run right after a blank line is indistinguishable from real
  // indentation. Before #3281's fix, checkProseOnlyDependency passed the
  // already-masked `text` into extractBlockedByIssueNumbers (which masks
  // its own input again), so the whole "Blocked by #1391" line was
  // silently dropped from the encoded set and wrongly flagged as an
  // unencoded coordination reference.
  const body = childBody({
    extraMarkers: '`x` Blocked by #1391\n\nOnce #1391 merges, this can start.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn when the reference already has a Depends on encoding', () => {
  const body = childBody({
    extraMarkers: 'Depends on #1391\n\nOnce #1391 merges, this can start.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn when the reference already has the non-blocking Refs encoding (#2236)', () => {
  const body = childBody({
    extraMarkers:
      'Refs #1391 (non-blocking)\n\nOnce #1391 merges, this can start.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency recognizes the non-blocking Refs form for a multi-target list (#2236)', () => {
  const body = childBody({
    extraMarkers:
      'Refs #1391, #1392 (non-blocking)\n\n' +
      'Once #1391 and #1392 merge, this can start.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency still warns on a plain Refs mention near coordination language (no regression, #2236)', () => {
  // The bare `Refs #NNN` form (no `(non-blocking)` annotation) was never an
  // encoded dependency before #2236 and must still be flagged -- only the
  // explicit non-blocking form is exempt.
  const body = childBody({
    extraMarkers: 'Refs #1391\n\nOnce #1391 merges, this can start.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a roadmap-parent breadcrumb sharing a paragraph with unrelated coordination language', () => {
  // Regression test for a real false-positive risk found while designing
  // this check: "Part of ... roadmap (#N)" is a common breadcrumb phrasing
  // in this repository's own issues, and the same long paragraph may
  // separately use a coordination word like "before" for something
  // unrelated later on. Paragraph-level scoping would conflate the two;
  // sentence-level scoping must not.
  const body = childBody({
    extraMarkers:
      'Part of the field-report batch-6 roadmap (#1386). The other ' +
      'session held before confirming the fix, unrelated to this reference.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a breadcrumb in one list item sharing a tight list with an unrelated coordination-language item', () => {
  // Regression test for a real false-positive risk: splitIntoSentences()
  // collapses all internal newlines to spaces before splitting on
  // terminal punctuation, so a tight Markdown list (items with no blank
  // line between them) with no periods at all would otherwise be treated
  // as one giant "sentence" spanning every bullet -- reintroducing the
  // exact same-paragraph conflation the roadmap-parent-breadcrumb test
  // above already guards against, just via list items instead of a long
  // prose paragraph.
  const body = childBody({
    extraMarkers:
      '- Part of roadmap #1386\n' +
      '- Before starting, confirm PR #1391 already lands the base change',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, 'warning');
  assert.match(finding.detail, /#1391/);
  assert.doesNotMatch(finding.detail, /#1386/);
});

test('prose-dependency recognizes a full GitHub issue/PR URL reference', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      'https://github.com/kurone-kito/idd-skill/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency still recognizes a full GitHub issue/PR URL reference when currentRepo matches', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      'https://github.com/kurone-kito/idd-skill/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency still recognizes a local URL wrapped in a Markdown link', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391) has merged.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a cross-repo full GitHub issue/PR URL reference when currentRepo is known', () => {
  // Regression test for a real false-positive risk: the encodings this
  // check recommends (`Blocked by #N` / `Depends on #N`) are inherently
  // local, so flagging a cross-repo URL reference gives actively wrong
  // advice, not just a nuisance false positive. Filtering requires an
  // explicit currentRepo (see the sibling "unknown repo" test below for
  // the unchanged default when it is absent).
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      'https://github.com/kurone-kito/other-repo/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a cross-repo URL wrapped in a Markdown link whose label repeats the same #N', () => {
  // Regression test for a real false-positive risk found by review on this
  // same PR: a cross-repo reference is often presented as a normal Markdown
  // link whose label repeats the issue number, e.g.
  // `[PR #1391](https://github.com/owner/other-repo/pull/1391)`. The URL is
  // correctly skipped as cross-repo, but without treating the whole link as
  // one match, the label's own bare `#1391` text would be independently
  // caught by the bare-# alternative and (wrongly) treated as local,
  // contradicting the guarantee the sibling test above establishes.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/other-repo/pull/1391) has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency still warns on a cross-repo URL reference when currentRepo is unknown', () => {
  // Preserves the pre-#1399-fix default (flag every full-URL reference)
  // when the caller cannot supply repo context, since a bare owner/repo
  // cannot be inferred from the body text alone.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      'https://github.com/kurone-kito/other-repo/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency currentRepo comparison is case-insensitive', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      'https://github.com/Kurone-Kito/IDD-Skill/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
});

test('prose-dependency leaves passed and the exit code unchanged even when it warns', () => {
  const body = childBody({
    extraMarkers: 'This requires #1391 merged first.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.equal(finding?.result, 'pass');
  assert.equal(report.passed, true);
});

test('prose-dependency ignores a coordination word and reference that only appear inside a fenced example', () => {
  const body = childBody({
    extraMarkers: [
      'For reference, phrasing to avoid looks like:',
      '',
      '```markdown',
      'Before doing X, verify PR #1391 already does Y.',
      '```',
    ].join('\n'),
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

// --- prose-dependency: trailing Markdown-link content (#1468) ---

test('prose-dependency recognizes a Markdown link whose target has a trailing URL fragment', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391#issuecomment-123) has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a cross-repo Markdown link with a trailing URL fragment when currentRepo is known', () => {
  // Regression test for the exact label-leak false positive this issue's
  // Background describes: without trailing-content support, this link
  // would fail the Markdown-link alternative and let its label's bare
  // `#1391` leak through to the bare-`#` alternative, wrongly flagging a
  // cross-repo reference as local.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/other-repo/pull/1391#issuecomment-123) has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a cross-repo Markdown link whose fragment contains a dot', () => {
  // Regression test for a review finding on this same PR (#1469): a
  // fragment charset restricted to [\w-]+ rejects a fragment containing a
  // `.` (e.g. a heading-anchor-style fragment), which fails the whole
  // Markdown-link alternative and reintroduces the exact label-leak this
  // shape exists to prevent -- the same failure mode as not tolerating a
  // fragment at all, just triggered by an overly narrow charset instead.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #12](https://github.com/kurone-kito/other-repo/pull/12#foo.bar) has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a cross-repo Markdown link with a non-ASCII fragment', () => {
  // Regression test for a review finding on this same PR (#1469): a
  // fragment charset restricted to ASCII \w rejects a non-ASCII fragment
  // (realistic for this repository, whose docs/issues carry Japanese
  // content routinely), with the same label-leak failure mode as above.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/other-repo/pull/1391#背景) has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency recognizes a Markdown link whose target has a trailing slash', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391/) has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a cross-repo Markdown link with a trailing slash when currentRepo is known', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/other-repo/pull/1391/) has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency recognizes a Markdown link whose target has a double-quoted title', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391 "Merge base change") has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency recognizes a Markdown link whose target has a single-quoted title', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      "[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391 'Merge base change') has merged.",
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a cross-repo Markdown link with a quoted title when currentRepo is known', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/other-repo/pull/1391 "Merge base change") has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a Markdown link with a trailing URL fragment when the number already has a Blocked by encoding', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by #1391\n\nBefore this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391#issuecomment-123) has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a Markdown link with a quoted title when the number already has a task-list encoding', () => {
  const body = childBody({
    extraMarkers:
      '- [ ] #1391\n\nBefore this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391 "Merge base change") has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

// --- prose-dependency: owner/repo#N shorthand (#1468) ---

test('prose-dependency flags an owner/repo#N shorthand naming currentRepo', () => {
  const body = childBody({
    extraMarkers:
      'Before starting, confirm kurone-kito/idd-skill#4321 has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#4321/);
});

test('prose-dependency does not warn on an owner/repo#N shorthand naming a different repo', () => {
  const body = childBody({
    extraMarkers:
      'Before starting, confirm kurone-kito/other-repo#4321 has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on an owner/repo#N shorthand when currentRepo is unknown', () => {
  // No behavior change from before this issue: this shorthand was never
  // recognized at all pre-#1468, so the default without currentRepo stays
  // "excluded" — the opposite default from the full-URL alternatives,
  // which stay flagged-by-default when currentRepo is unknown.
  const body = childBody({
    extraMarkers:
      'Before starting, confirm kurone-kito/idd-skill#4321 has shipped.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency owner/repo#N shorthand currentRepo comparison is case-insensitive', () => {
  const body = childBody({
    extraMarkers:
      'Before starting, confirm Kurone-Kito/IDD-Skill#4321 has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#4321/);
});

test('prose-dependency does not warn on an owner/repo#N shorthand when the number already has a Depends on encoding', () => {
  const body = childBody({
    extraMarkers:
      'Depends on #4321\n\nBefore starting, confirm ' +
      'kurone-kito/idd-skill#4321 has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not misparse a three-segment slash path ending in #N as an owner/repo#N shorthand', () => {
  // Regression test for the new alternative's own false-positive risk: a
  // greedy owner/repo#N match starting mid-path (e.g. the "b/c#123" tail of
  // "a/b/c#123") would misread an unrelated multi-segment path as a
  // shorthand reference. The shared (?<![\w/]) lookbehind must reject
  // starting the match right after another `/`.
  const body = childBody({
    extraMarkers: 'Before starting, see a/b/c#4321 for details.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

// --- prose-dependency: reference-style Markdown links (#1472) ---

test('prose-dependency recognizes a reference-style Markdown link target', () => {
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][upstream] must land.\n\n' +
      '[upstream]: https://github.com/kurone-kito/idd-skill/pull/1391',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a cross-repo reference-style Markdown link when currentRepo is known', () => {
  // Regression test for the exact scenario #1472 describes: without
  // resolving the reference-style link to its definition's URL, the
  // label's own bare `#1391` leaks through to the bare-`#` alternative and
  // gets wrongly flagged as local even though the definition targets
  // another repository.
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][upstream] must land.\n\n' +
      '[upstream]: https://github.com/acme/other-repo/pull/1391',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a cross-repo reference-style link with a query string', () => {
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][upstream] must land.\n\n' +
      '[upstream]: https://github.com/acme/other-repo/pull/1391?tab=files',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency still warns on a cross-repo reference-style Markdown link when currentRepo is unknown', () => {
  // Preserves the same default polarity as the full-URL and Markdown-link
  // alternatives: without repo context, a reference-style link is still
  // flagged by default.
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][upstream] must land.\n\n' +
      '[upstream]: https://github.com/acme/other-repo/pull/1391',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a cross-repo collapsed reference link when currentRepo is known', () => {
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][] must land.\n\n' +
      '[PR #1391]: https://github.com/acme/other-repo/pull/1391',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a reference-style Markdown link when the number already has a Blocked by encoding', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by #1391\n\nBefore starting, [PR #1391][upstream] must land.\n\n' +
      '[upstream]: https://github.com/kurone-kito/idd-skill/pull/1391',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency resolves a reference-style link whose definition uses an angle-bracket destination', () => {
  // Regression test for a real review finding on this same PR (Copilot):
  // CommonMark (section 6.6) allows a reference definition's destination
  // to be wrapped in angle brackets (`[ref]: <https://...>`). Without
  // stripping the brackets before rewriting, the usage would become
  // `[text](<https://...>)`, which the Markdown-link alternative does not
  // recognize, silently leaving the reference-style link unresolved and
  // re-leaking the label's bare `#N` -- the same failure mode this item
  // exists to prevent, just for this one destination-encoding shape.
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][upstream] must land.\n\n' +
      '[upstream]: <https://github.com/acme/other-repo/pull/1391>',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not resolve a reference-style link whose ref has no matching definition', () => {
  // A dangling ref (no matching `[ref]: target` definition anywhere in
  // the body) is left as literal text -- it falls through to the bare-`#`
  // alternative like any other unrecognized bracket shape, the same
  // fallback that already applies to every other unmatched shape.
  const body = childBody({
    extraMarkers: 'Before starting, [PR #1391][missing-ref] must land.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency resolves a reference-style link whose ref label differs in case and whitespace from its definition', () => {
  // CommonMark compares reference labels case-insensitively after
  // trimming and collapsing internal whitespace (normalizeLinkReferenceLabel).
  // Every other reference-style test uses an identical single-word label
  // on both sides, which would still resolve-and-flag correctly (via the
  // bare-`#` fallback) even if label normalization were entirely broken --
  // not a discriminating test. A *cross-repo* definition with currentRepo
  // known is: if normalization fails to match "Upstream  PR" to "upstream
  // pr", the usage is left unresolved, falls through to the bare-`#`
  // alternative (which has no owner/repo of its own and is therefore
  // always treated as local, unlike the resolved Markdown-link form),
  // and gets wrongly flagged -- only correct label resolution lets the
  // cross-repo exclusion apply.
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][Upstream  PR] must land.\n\n' +
      '[upstream pr]: https://github.com/acme/other-repo/pull/1391',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency resolves an unindented top-level definition continuation', () => {
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][upstream] must land.\n\n' +
      '[upstream]:\n' +
      'https://github.com/acme/other-repo/pull/1391',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, undefined);
});

test('prose-dependency does not treat an ordinary paragraph as a definition title', () => {
  const body = childBody({
    extraMarkers:
      'Before starting, [PR #1391][upstream] must land.\n\n' +
      '[previous]: https://github.com/acme/other-repo/pull/1390\n' +
      'ordinary paragraph\n' +
      '[upstream]: https://github.com/acme/other-repo/pull/1391',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

// --- prose-dependency: nested list item parent-scope loss (#1472) ---

test('prose-dependency recognizes a nested list item reference alongside its parent bullet coordination language', () => {
  const body = childBody({
    extraMarkers: '- Before starting this work:\n  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a nested list item reference when the number already has a Blocked by encoding', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by #1391\n\n- Before starting this work:\n  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency still separates top-level sibling list items sharing a tight list with a nested child', () => {
  // Regression guard: the nested-scoping fix above must not regress the
  // original tight-list sentence-conflation fix for TOP-LEVEL siblings --
  // a nested child's own reference must not leak into an unrelated
  // top-level sibling bullet's block.
  const body = childBody({
    extraMarkers:
      '- Part of roadmap #1386\n' +
      '- Before starting this work:\n' +
      '  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, 'warning');
  assert.match(finding.detail, /#1391/);
  assert.doesNotMatch(finding.detail, /#1386/);
});

test('prose-dependency recognizes a tab-indented nested child as deeper than its space-indented parent', () => {
  // Regression test for a real review finding on this same PR (Codex):
  // CommonMark expands a tab to the next column that is a multiple of 4
  // when it participates in block structure, so a tab-indented marker
  // (raw length 1) can still be a deeper nested child than a 2-space
  // parent (raw length 2) once expanded (column 4 vs. column 2). A raw
  // character-count comparison would undercount the tab and wrongly
  // treat this as a same-or-shallower marker, starting a new block and
  // losing the parent's coordination language -- the same failure mode
  // the nested-scoping fix above exists to prevent.
  const body = childBody({
    extraMarkers: '  - Before starting this work:\n\t- PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

// --- prose-dependency: every nested sibling under one parent, not just
// the first (#1474) ---

test('prose-dependency recognizes a reference in the second nested child under one parent, not only the first', () => {
  // Regression test for the exact gap #1474 tracks: the pre-#1474
  // single-most-recently-seen-marker comparison kept only the FIRST
  // child merged with the parent's block -- once that first child was
  // processed, the comparison value became the child's own (deeper)
  // indentation, so the second same-depth child compared against that
  // instead of the parent and started a fresh block, losing the
  // parent's coordination language exactly like every child did before
  // #1472 shipped.
  const body = childBody({
    extraMarkers:
      '- Before starting this work:\n' +
      '  - Gather context\n' +
      '  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency recognizes a reference in the third nested child under one parent', () => {
  // Generalizes the second-child case above to a third sibling, proving
  // the indentation-ancestry stack scopes every child at a given depth
  // with the parent -- not merely the first two.
  const body = childBody({
    extraMarkers:
      '- Before starting this work:\n' +
      '  - Gather context\n' +
      '  - Draft the plan\n' +
      '  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency recognizes a reference nested under a non-first branch of a multi-level list', () => {
  // Multi-level nesting (grandparent / two sibling parent branches /
  // child), reference in a child under the SECOND (non-first) branch.
  // Under the pre-#1474 single-most-recently-seen-marker comparison,
  // once the first branch's own child was processed, the comparison
  // value sat at that child's depth; the second branch's marker (same
  // depth as the first branch) started a fresh block with nothing
  // carried over, so the grandparent's coordination language never
  // reached the second branch's own child -- the reference was silently
  // never flagged. The indentation-ancestry stack fixes this: every
  // node still open above the current one (grandparent, and this
  // branch) prefixes the leaf block, regardless of what an earlier
  // sibling branch already consumed.
  const body = childBody({
    extraMarkers:
      '- Before this release:\n' +
      '  - First branch: nothing notable here\n' +
      '  - Second branch:\n' +
      '    - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not merge plain prose directly followed by a list item with no blank line', () => {
  // Regression guard for the preamble-flush rule the #1474 rework
  // introduces: lines seen before any list marker opens must still be
  // flushed as their OWN block the moment the first marker appears
  // (matching pre-#1474 behavior), not merged into the first list
  // item's block. No terminal punctuation is used deliberately -- an
  // incorrect merge of the preamble into the following list item's
  // block would put the keyword and the reference in the same
  // sentence (nothing else would split them apart), which would wrongly
  // flag it.
  const body = childBody({
    extraMarkers: 'Confirm before merging\n- PR #1391 is an unrelated bullet',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

// --- prose-dependency: continuation-line and loose-list ancestor
// scoping gaps (#1476) ---

test('prose-dependency attributes a continuation line to its true ancestor, not the deepest open child', () => {
  // Regression test for the exact gap #1476 tracks: a continuation line
  // (no list marker of its own) resuming at an ancestor's own
  // indentation -- after a deeper child has already opened -- was
  // always glued to whatever child happened to be deepest-open at that
  // point, regardless of the continuation's own indentation. Here
  // "Before starting, confirm scope" sits at the SAME 2-space
  // indentation as the two children's own markers, which is also where
  // continuation text belonging to the (0-indent) parent's own body
  // would land; the fix walks the ancestry stack to find the deepest
  // node whose indent is still strictly less than the continuation's
  // own, so the coordination language lands on the parent -- reaching
  // the later sibling "PR #1391" -- not on "Gather context" alone.
  const body = childBody({
    extraMarkers:
      '- Parent task\n' +
      '  - Gather context\n' +
      '  Before starting, confirm scope\n' +
      '  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency preserves ancestor scope across a loose list blank line between sibling items', () => {
  // Regression test for the second gap #1476 tracks: checkProseOnlyDependency
  // split text into paragraphs on every blank line, so a loose list
  // (blank line between sibling items, ordinary valid CommonMark) lost
  // the earlier paragraph's still-open ancestor ("Before starting:")
  // the moment splitIntoListItemBlocks ran on the second item's
  // paragraph independently. splitIntoParagraphs now bridges exactly
  // one blank line between two loose-list chunks before
  // splitIntoListItemBlocks ever runs, so this behaves the same as the
  // already-passing tight-list case above.
  const body = childBody({
    extraMarkers:
      '- Before starting:\n' +
      '  - Gather context\n' +
      '\n' +
      '  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency preserves ancestor scope across a loose list spanning three sibling items', () => {
  // Generalizes the loose-list fix to a THIRD sibling (blank line
  // before both the second and third items), mirroring the existing
  // tight-list third-child test above -- proves the merge in
  // splitIntoParagraphs folds left-to-right against the running
  // accumulator rather than only handling a single pairwise merge.
  const body = childBody({
    extraMarkers:
      '- Before starting this work:\n' +
      '  - Gather context\n' +
      '\n' +
      '  - Draft the plan\n' +
      '\n' +
      '  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not graft a deeper-indented unrelated item onto a keyword-bearing item across a loose-list blank line', () => {
  // Regression guard for a false positive the loose-list merge must
  // not introduce: bridging is only safe when the right chunk's first
  // marker is no deeper than whatever is still open at the end of the
  // left chunk (a genuine sibling/ancestor continuation). Without that
  // indentation guard, this RIGHT chunk -- indented deeper than the
  // left chunk's only (0-indent) item -- would be grafted on as a
  // fresh CHILD instead of staying a wholly separate, unrelated
  // bullet. Because the left item has no terminal punctuation, the
  // flattened block would become one "sentence" that spuriously pairs
  // the left item's own coordination language ("before") with the
  // right item's unrelated reference.
  const body = childBody({
    extraMarkers:
      '- Before merging confirm CI is green\n' +
      '\n' +
      '  - Unrelated aside mentioning PR #1391, no coordination language here',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not bridge two blank lines between list items as one loose list', () => {
  // Guard: the loose-list merge is scoped to EXACTLY one blank line
  // (matching the issue's own "a loose list (blank line between
  // sibling items)" framing) -- two or more blank lines is a harder
  // paragraph break and is not bridged, keeping today's behavior for
  // that stronger separator.
  const body = childBody({
    extraMarkers:
      '- Before starting this work:\n' +
      '  - Gather context\n' +
      '\n\n' +
      '  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not bridge a blank line between plain prose and a following unrelated list item', () => {
  // Guard: the loose-list merge requires the left chunk to contain a
  // list-item marker; a chunk of plain prose (no marker at all) is
  // never a bridge candidate, so a coordination keyword in ordinary
  // prose does not reach across a blank line into an unrelated
  // following bullet's reference either.
  const body = childBody({
    extraMarkers:
      'Confirm before merging this section\n' +
      '\n' +
      '- PR #1391 is an unrelated bullet',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency bridges a loose-list blank line to a shallower open ancestor, not just the same depth', () => {
  // Regression test for a CodeRabbit review nitpick on this PR: every
  // other loose-list positive test above resumes at exactly the same
  // depth as the left chunk's tail node (rightHeadIndent === leftTailIndent),
  // never exercising the genuinely-shallower branch of the
  // `rightHeadIndent <= leftTailIndent` guard in
  // isBridgeableLooseListBoundary. Here the left chunk ends three levels
  // deep ("Sub-detail" at indent 4), and the item after the blank line
  // resumes at "Gather context"'s own (shallower, indent-2) level --
  // strictly less than 4, not equal to it. The bridge must still fire so
  // "Before starting:" (the root) reaches "PR #1391".
  const body = childBody({
    extraMarkers:
      '- Before starting:\n' +
      '  - Gather context\n' +
      '    - Sub-detail\n' +
      '\n' +
      '  - PR #1391 must land',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not bridge a loose-list blank line when the left chunk ends in plain prose, not a marker', () => {
  // Regression test for a Codex review finding on this PR: `- Before
  // merging\n  - child\nIndependent prose` visually reads as the nested
  // list having ended before the blank line -- "Independent prose" sits
  // unindented at column 0, directly under "child"'s own bullet.
  // (CommonMark's lazy-continuation rule technically still absorbs it
  // into "child"'s own paragraph rather than ending the list -- verified
  // against three independent renderers, including GitHub's own
  // `/markdown` API -- but that is a well-known surprising edge case;
  // this advisory-only check follows the same reading a human author (and
  // this PR's own Codex review) would give it, not the stricter spec
  // rule.) lastListItemMarkerIndent previously found "child" as the left
  // chunk's last MARKER line and used its indentation as "whatever is
  // still open", ignoring the trailing continuation line (attached via
  // the ancestry walk, since nothing but a marker line closes a node)
  // that followed it. That let the bridge fire and scope "Before" onto
  // the next chunk's "#1391" -- a reference a human author reading this
  // shape would not expect it to reach. A trailing continuation line
  // after the left chunk's last marker now blocks the bridge entirely,
  // matching the pre-#1476 behavior for this shape (paragraph splitting
  // already kept the two references apart).
  const body = childBody({
    extraMarkers:
      '- Before merging\n' +
      '  - child\n' +
      'Independent prose\n' +
      '\n' +
      '  - PR #1391',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

// --- prose-dependency: empty-string currentRepo (#1472) ---

test('prose-dependency treats an empty-string currentRepo as unknown', () => {
  // Regression test for the exact bug #1472 describes: `currentRepo !==
  // undefined` is true for `''`, so a local full-URL reference was
  // silently excluded (misread as cross-repo) instead of flagged by the
  // "unknown repo" default.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      'https://github.com/kurone-kito/idd-skill/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child', currentRepo: '' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency treats a whitespace-only currentRepo as unknown', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      'https://github.com/kurone-kito/idd-skill/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: '   ',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency trims a currentRepo with incidental leading/trailing whitespace before comparing', () => {
  // normalizeCurrentRepo's non-empty branch returns the trimmed value, not
  // the original string. A *local* URL reference is the discriminating
  // case: an explicit currentRepo that matches the reference's owner/repo
  // is still flagged by design (see the AuditOptions.currentRepo JSDoc),
  // so if trimming were broken -- comparing the padded string as-is --
  // the padded value would never equal the unpadded local repo, the
  // reference would be wrongly treated as cross-repo, and this would
  // silently NOT warn instead.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      'https://github.com/kurone-kito/idd-skill/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: '  kurone-kito/idd-skill  ',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn with an empty-string currentRepo when the number already has a Blocked by encoding', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by #1391\n\nBefore this can start, confirm ' +
      'https://github.com/kurone-kito/idd-skill/pull/1391 has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child', currentRepo: '' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

// --- prose-dependency: escaped quotes in a Markdown link title (#1472) ---

test('prose-dependency recognizes a Markdown link whose quoted title contains an escaped double quote', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391 "reviewed \\"API\\"") has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency recognizes a Markdown link whose quoted title contains an escaped single quote', () => {
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      "[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391 'reviewed \\'API\\'') has merged.",
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /#1391/);
});

test('prose-dependency does not warn on a cross-repo Markdown link with an escaped-quote title when currentRepo is known', () => {
  // Regression test for the exact label-leak #1472 describes: without
  // tolerating the escaped quote, the title sub-pattern closes early, the
  // whole Markdown-link alternative fails, and the label's own bare
  // `#1391` leaks through to the bare-`#` alternative and gets wrongly
  // flagged as local even though the link targets another repository.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/other-repo/pull/1391 "reviewed \\"API\\"") has shipped.',
  });
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    currentRepo: 'kurone-kito/idd-skill',
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not warn on a Markdown link with an escaped-quote title when the number already has a Blocked by encoding', () => {
  const body = childBody({
    extraMarkers:
      'Blocked by #1391\n\nBefore this can start, confirm ' +
      '[PR #1391](https://github.com/kurone-kito/idd-skill/pull/1391 "reviewed \\"API\\"") has merged.',
  });
  const report = auditAuthoredIssue(body, { shape: 'child' });
  const finding = report.findings.find(
    (entry) => entry.id === 'prose-dependency',
  );
  assert.ok(finding, 'prose-dependency finding should be present');
  assert.equal(finding.severity, undefined);
});

test('prose-dependency does not exhibit catastrophic backtracking on an adversarial escaped-quote-like run', () => {
  // Regression test for a real exponential-backtracking vulnerability
  // CodeQL caught in this PR's first draft of the escaped-quote fix: an
  // earlier version of the title sub-pattern let its "any non-quote,
  // non-newline character" alternative also match a bare backslash,
  // overlapping with the "backslash + any character" escape alternative.
  // That overlap gives the engine a combinatorially large (Fibonacci-many)
  // number of ways to partition a long run of backslashes before
  // concluding no match is possible, once no real closing quote/paren
  // follows -- an unbounded-length adversarial title is plausible input
  // (e.g. a pasted issue body). The fixed pattern excludes a literal
  // backslash from that character class, making the two alternatives
  // non-overlapping, so this must stay linear-time regardless of run
  // length.
  const body = childBody({
    extraMarkers:
      'Before this can start, confirm ' +
      `[x](https://github.com/o/r/pull/1 "${'\\!'.repeat(5000)}`,
  });
  const start = Date.now();
  auditAuthoredIssue(body, { shape: 'child' });
  const elapsedMs = Date.now() - start;
  assert.ok(
    elapsedMs < 2000,
    `expected linear-time evaluation, took ${elapsedMs}ms`,
  );
});

// --- shape / markerPrefix pass-through ---

test('the report echoes the declared shape and resolved markerPrefix', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    markerPrefix: 'custom-prefix',
  });
  assert.equal(report.shape, 'orphan');
  assert.equal(report.markerPrefix, 'custom-prefix');
});

test('markerPrefix defaults to idd-skill when not provided', () => {
  const report = auditAuthoredIssue(orphanBody(), { shape: 'orphan' });
  assert.equal(report.markerPrefix, 'idd-skill');
});

// --- authoring-owner-marker-trail (#2621) ---

const TEST_BODY_SHA256 = 'a'.repeat(64);

function ownerMarkerComment({
  target = 'kurone-kito/idd-skill#9001',
  mode = 'acquire',
  set = 'set-xyz789',
  session = 'sess-1',
  bodySha256 = TEST_BODY_SHA256,
}: {
  target?: string;
  mode?: string;
  set?: string;
  session?: string;
  bodySha256?: string;
} = {}): { body: string } {
  return {
    body: `<!-- idd-skill-authoring-owner: target=${target}; anchor=kurone-kito/idd-skill#9001; mode=${mode}; owner=owner-tok1; set=${set}; session=${session}; body-sha256=${bodySha256}; snapshot-sha256=none; supersedes=none -->`,
  };
}

function publicationIntentComment({
  target = 'target-abc123',
  issue = 'kurone-kito/idd-skill#9001',
  state = 'member',
}: {
  target?: string;
  issue?: string;
  state?: string;
} = {}): {
  body: string;
} {
  return {
    body: `<!-- idd-skill-authoring-publication-intent: target=${target}; anchor=kurone-kito/idd-skill#9001; set=set-xyz789; session=sess-1; token=pub-token1; journal=kurone-kito/idd-skill#9001; issue=${issue}; actor=kurone-kito; state=${state} -->`,
  };
}

function bodyWithPublicationLine(): string {
  return `<!-- idd-skill-authoring-publication: target=target-abc123; anchor=kurone-kito/idd-skill#9001; set=set-xyz789; session=sess-1; token=pub-token1 -->\n\n${orphanBody()}`;
}

test('authoring-owner-marker-trail is not applicable when the issue does not carry the authoring label', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: [],
    comments: [],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
  assert.match(finding?.detail ?? '', /not applicable.*authoring label/);
});

test('authoring-owner-marker-trail is not applicable when no comment data is supplied', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
  assert.match(finding?.detail ?? '', /not applicable.*comment data/);
});

test('authoring-owner-marker-trail fails when no valid owner-marker comment exists', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    comments: [],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /no valid authoring-owner comment/);
});

test('authoring-owner-marker-trail fails when the only owner-marker mode is heartbeat', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    comments: [ownerMarkerComment({ mode: 'heartbeat' })],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail fails when the owner-marker target does not match the current issue', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    comments: [ownerMarkerComment({ target: 'kurone-kito/idd-skill#9002' })],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail passes on an edit (not a new issue) with a valid owner-marker', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    comments: [ownerMarkerComment()],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
  assert.match(finding?.detail ?? '', /not a new issue/);
});

test('authoring-owner-marker-trail fails when a new issue is missing the leading publication-token line', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    newIssue: true,
    comments: [ownerMarkerComment()],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /missing.*publication marker/);
});

test('authoring-owner-marker-trail fails when the publication line is well-formed but not the first line', () => {
  const report = auditAuthoredIssue(
    `${orphanBody()}\n\n<!-- idd-skill-authoring-publication: target=target-abc123; anchor=kurone-kito/idd-skill#9001; set=set-xyz789; session=sess-1; token=pub-token1 -->`,
    {
      shape: 'orphan',
      labels: ['status:authoring'],
      newIssue: true,
      comments: [ownerMarkerComment()],
    },
  );
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail passes a new issue when journal comments are not supplied (not applicable for the journal half)', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    newIssue: true,
    comments: [ownerMarkerComment()],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
  assert.match(finding?.detail ?? '', /not applicable.*journal/);
});

test('authoring-owner-marker-trail fails when no journal record reaches state=member or later', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    newIssue: true,
    comments: [ownerMarkerComment()],
    journalComments: [publicationIntentComment({ state: 'pending' })],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail fails when the journal record names a different issue', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [ownerMarkerComment()],
    journalComments: [
      publicationIntentComment({ issue: 'kurone-kito/idd-skill#9999' }),
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail passes a fully compliant new-issue trail', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [ownerMarkerComment()],
    journalComments: [publicationIntentComment()],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
});

test('authoring-owner-marker-trail label comparison is case-insensitive', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['Status:Authoring'],
    comments: [],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail rejects a journal record that shares only the target (different generation)', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [ownerMarkerComment()],
    journalComments: [
      {
        body: '<!-- idd-skill-authoring-publication-intent: target=target-abc123; anchor=kurone-kito/idd-skill#9001; set=DIFFERENT-set; session=sess-1; token=pub-token1; journal=kurone-kito/idd-skill#9001; issue=kurone-kito/idd-skill#9001; actor=kurone-kito; state=member -->',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail rejects an owner marker from a different generation than the publication marker', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [
      ownerMarkerComment({ set: 'STALE-set', session: 'STALE-session' }),
    ],
    journalComments: [publicationIntentComment()],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail rejects a malformed digest field on the owner marker', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    comments: [
      {
        body: '<!-- idd-skill-authoring-owner: target=kurone-kito/idd-skill#9001; anchor=kurone-kito/idd-skill#9001; mode=acquire; owner=owner-tok1; set=set-xyz789; session=sess-1; body-sha256=garbage; snapshot-sha256=none; supersedes=none -->',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail rejects issue=none on a state=member journal record', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [ownerMarkerComment()],
    journalComments: [publicationIntentComment({ issue: 'none' })],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail requires the publication marker as the literal first bytes (no leading blank line)', () => {
  const report = auditAuthoredIssue(`\n${bodyWithPublicationLine()}`, {
    shape: 'orphan',
    labels: ['status:authoring'],
    newIssue: true,
    comments: [ownerMarkerComment()],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail rejects body-sha256=none for a qualifying acquire-mode marker', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    comments: [ownerMarkerComment({ bodySha256: 'none' })],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail validates the new-issue publication line even when no comment data is supplied', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    newIssue: true,
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /missing.*publication marker/);
});

test('authoring-owner-marker-trail reports not-applicable (not fail) for a compliant new-issue body when comments are not supplied', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    newIssue: true,
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
  assert.match(finding?.detail ?? '', /not applicable/);
});

test('authoring-owner-marker-trail compares issue identity case-insensitively', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'Kurone-Kito/Idd-Skill',
    issueNumber: 9001,
    comments: [ownerMarkerComment({ target: 'kurone-kito/idd-skill#9001' })],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
});

test('authoring-owner-marker-trail ignores a marker-shaped fenced-code example in a comment', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    comments: [
      {
        body: `\`\`\`html\n${ownerMarkerComment().body}\n\`\`\``,
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail rejects issue=none at state=member even when the current issue is unknown', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    newIssue: true,
    comments: [ownerMarkerComment()],
    journalComments: [publicationIntentComment({ issue: 'none' })],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

// --- authoring-marker-minimization-backlog (#2896) ---

function canonicalOwnerMarkerBody({
  target = 'kurone-kito/idd-skill#9001',
  mode = 'acquire',
}: {
  target?: string;
  mode?:
    | 'acquire'
    | 'resume'
    | 'bootstrap'
    | 'heartbeat'
    | 'release'
    | 'release-guard'
    | 'release-complete';
} = {}): string {
  return renderAuthoringOwnerMarker({
    markerPrefix: 'idd-skill',
    target,
    anchor: target,
    mode,
    owner: 'owner-tok1',
    set: 'set-xyz789',
    session: 'sess-1',
    bodySha256: TEST_BODY_SHA256,
    snapshotSha256: 'none',
    supersedes: 'none',
  });
}

function canonicalPublicationIntentBody({
  target = 'target-abc123',
  state = 'member',
}: {
  target?: string;
  state?: 'pending' | 'member' | 'cleanup' | 'abandoned';
} = {}): string {
  return renderAuthoringPublicationIntentMarker({
    markerPrefix: 'idd-skill',
    target,
    anchor: 'kurone-kito/idd-skill#9001',
    set: 'set-xyz789',
    session: 'sess-1',
    token: 'pub-token1',
    journal: 'kurone-kito/idd-skill#9001',
    issue: 'kurone-kito/idd-skill#9001',
    actor: 'kurone-kito',
    state,
  });
}

test('authoring-marker-minimization-backlog is not applicable when neither comments nor journalComments are supplied', () => {
  const report = auditAuthoredIssue(orphanBody(), { shape: 'orphan' });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, undefined);
  assert.match(finding?.detail ?? '', /not applicable/);
});

test('authoring-marker-minimization-backlog reports zero when only one canonical owner marker exists (nothing superseded yet)', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [{ body: canonicalOwnerMarkerBody() }],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, undefined);
  assert.match(finding?.detail ?? '', /authoring-owner: 0/);
});

test('authoring-marker-minimization-backlog counts every canonical owner marker except the newest (last in array order)', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [
      { body: canonicalOwnerMarkerBody({ mode: 'acquire' }) },
      { body: canonicalOwnerMarkerBody({ mode: 'heartbeat' }) },
      { body: canonicalOwnerMarkerBody({ mode: 'release' }) },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /authoring-owner: 2/);
});

test('authoring-marker-minimization-backlog excludes a comment already reported isMinimized', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [
      {
        body: canonicalOwnerMarkerBody({ mode: 'acquire' }),
        isMinimized: true,
      },
      { body: canonicalOwnerMarkerBody({ mode: 'heartbeat' }) },
      { body: canonicalOwnerMarkerBody({ mode: 'release' }) },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.match(finding?.detail ?? '', /authoring-owner: 1/);
});

test('authoring-marker-minimization-backlog ignores a non-byte-exact match (blank-line separator variant), matching the live sweep', () => {
  const canonical = canonicalOwnerMarkerBody({ mode: 'acquire' });
  const blankLineVariant = canonical.replace(
    '\n_Issue-authoring',
    '\n\n_Issue-authoring',
  );
  assert.notEqual(blankLineVariant, canonical);
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [
      { body: blankLineVariant },
      { body: canonicalOwnerMarkerBody({ mode: 'release' }) },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.match(finding?.detail ?? '', /authoring-owner: 0/);
});

test('authoring-marker-minimization-backlog counts the authoring-publication-intent family from journalComments independently', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    journalComments: [
      { body: canonicalPublicationIntentBody({ state: 'pending' }) },
      { body: canonicalPublicationIntentBody({ state: 'member' }) },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /authoring-publication-intent: 1/);
  // The owner half was never supplied (no `comments` option) -- it must
  // report as "not checked", never as a confirmed "0" (#2896 review):
  // collapsing the two would misreport "never counted" as "counted,
  // found none".
  assert.match(finding?.detail ?? '', /authoring-owner: not checked/);
});

test('authoring-marker-minimization-backlog distinguishes "not checked" from "checked, zero found" for the omitted family', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [{ body: canonicalOwnerMarkerBody() }],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  // Only one canonical owner marker -- nothing superseded -- so the total
  // stays 0 and this finding carries no warning severity, but the
  // never-supplied journalComments half must still read "not checked",
  // never a bare "0".
  assert.equal(finding?.severity, undefined);
  assert.match(finding?.detail ?? '', /authoring-owner: 0\b/);
  assert.match(
    finding?.detail ?? '',
    /authoring-publication-intent: not checked/,
  );
});

test('authoring-marker-minimization-backlog treats an empty comments array as checked (zero found), not "not applicable"', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.equal(finding?.result, 'pass');
  assert.doesNotMatch(finding?.detail ?? '', /not applicable/);
  assert.match(finding?.detail ?? '', /authoring-owner: 0\b/);
});

test('authoring-marker-minimization-backlog computes "newest" independently per family in a mixed-family comments array', () => {
  // Both families appear in the SAME comments array (an unrealistic but
  // worth-covering shape): the owner family's "newest" must be its own
  // last owner-family match, not simply the array's last element overall
  // (which here is a publication-intent match).
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [
      { body: canonicalOwnerMarkerBody({ mode: 'acquire' }) },
      { body: canonicalOwnerMarkerBody({ mode: 'release' }) },
      { body: canonicalPublicationIntentBody({ state: 'member' }) },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  // The 'acquire' owner marker is superseded by the later 'release' one
  // even though a later, different-family comment follows it.
  assert.match(finding?.detail ?? '', /authoring-owner: 1/);
});

test('authoring-marker-minimization-backlog excludes a non-canonical variant even when it is the last array entry', () => {
  const blankLineVariant = canonicalOwnerMarkerBody({
    mode: 'release',
  }).replace('\n_Issue-authoring', '\n\n_Issue-authoring');
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [
      { body: canonicalOwnerMarkerBody({ mode: 'acquire' }) },
      // Last in array order, but not a byte-exact canonical match, so it
      // must not become the "newest" match -- there is then only one
      // real canonical match ('acquire'), so nothing is superseded.
      { body: blankLineVariant },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.match(finding?.detail ?? '', /authoring-owner: 0\b/);
});

test('authoring-marker-minimization-backlog is not gated on the authoring label', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: [],
    comments: [
      { body: canonicalOwnerMarkerBody({ mode: 'acquire' }) },
      { body: canonicalOwnerMarkerBody({ mode: 'release' }) },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.equal(finding?.severity, 'warning');
  assert.match(finding?.detail ?? '', /authoring-owner: 1/);
});

test('authoring-marker-minimization-backlog never fails the report, even with a nonzero backlog', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [
      { body: canonicalOwnerMarkerBody({ mode: 'acquire' }) },
      { body: canonicalOwnerMarkerBody({ mode: 'release' }) },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.equal(finding?.result, 'pass');
  assert.equal(report.passed, true);
});

test('authoring-marker-minimization-backlog without trustedMarkerActors counts every byte-exact match regardless of author (backward compatible)', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    comments: [
      {
        body: canonicalOwnerMarkerBody({ mode: 'acquire' }),
        author: 'some-untrusted-user',
      },
      { body: canonicalOwnerMarkerBody({ mode: 'release' }) },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.match(finding?.detail ?? '', /authoring-owner: 1/);
  assert.match(finding?.detail ?? '', /not author-trust-filtered/);
});

test('authoring-marker-minimization-backlog with trustedMarkerActors excludes an untrusted-author match from the count (#2896 review, Codex)', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    trustedMarkerActors: ['kurone-kito'],
    comments: [
      {
        body: canonicalOwnerMarkerBody({ mode: 'acquire' }),
        author: 'some-untrusted-user',
      },
      {
        body: canonicalOwnerMarkerBody({ mode: 'release' }),
        author: 'kurone-kito',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  // The untrusted-author 'acquire' match is superseded but is never
  // actually clearable by the live sweep -- it must not count as
  // eligible, and the detail text must not repeat the "unfiltered"
  // caveat once trustedMarkerActors is actually supplied.
  assert.match(finding?.detail ?? '', /authoring-owner: 0\b/);
  assert.doesNotMatch(finding?.detail ?? '', /not author-trust-filtered/);
});

test('authoring-marker-minimization-backlog with trustedMarkerActors counts a trusted-author match (case-insensitive)', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    trustedMarkerActors: ['Kurone-Kito'],
    comments: [
      {
        body: canonicalOwnerMarkerBody({ mode: 'acquire' }),
        author: 'kurone-kito',
      },
      {
        body: canonicalOwnerMarkerBody({ mode: 'release' }),
        author: 'KURONE-KITO',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.match(finding?.detail ?? '', /authoring-owner: 1/);
});

test('authoring-marker-minimization-backlog with trustedMarkerActors excludes a match with no author at all', () => {
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    trustedMarkerActors: ['kurone-kito'],
    comments: [
      // No `author` field -- unknown authorship must not be treated as
      // trusted merely because a trust set was supplied.
      { body: canonicalOwnerMarkerBody({ mode: 'acquire' }) },
      {
        body: canonicalOwnerMarkerBody({ mode: 'release' }),
        author: 'kurone-kito',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.match(finding?.detail ?? '', /authoring-owner: 0\b/);
});

test('authoring-marker-minimization-backlog excludes an untrusted-author match from newest-selection, not only from the count (#2896 round 2 review, Codex)', () => {
  // The trailing 'release' marker has an UNTRUSTED author. A naive design
  // that only filters trust for the eligible count (not for candidate
  // selection) would let this untrusted match "steal" newest status,
  // wrongly making the legitimate trusted 'acquire' marker before it read
  // as superseded backlog -- exactly backwards, since "syntax alone never
  // grants ownership" (contract.md). The untrusted match must be excluded
  // from the candidate set entirely: with only one real (trusted)
  // candidate left, nothing is superseded and the count stays 0.
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    trustedMarkerActors: ['kurone-kito'],
    comments: [
      {
        body: canonicalOwnerMarkerBody({ mode: 'acquire' }),
        author: 'kurone-kito',
      },
      {
        body: canonicalOwnerMarkerBody({ mode: 'release' }),
        author: 'some-untrusted-user',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.match(finding?.detail ?? '', /authoring-owner: 0\b/);
  assert.equal(finding?.severity, undefined);
});

test('authoring-marker-minimization-backlog: an untrusted match sandwiched between two trusted matches never becomes "newest" and is skipped as a candidate', () => {
  // Three candidates: trusted 'acquire', untrusted 'heartbeat', trusted
  // 'release'. The untrusted middle one must never count as either the
  // eligible backlog or the newest -- the two trusted candidates
  // ('acquire' superseded by 'release') are the only real pair here.
  const report = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    trustedMarkerActors: ['kurone-kito'],
    comments: [
      {
        body: canonicalOwnerMarkerBody({ mode: 'acquire' }),
        author: 'kurone-kito',
      },
      {
        body: canonicalOwnerMarkerBody({ mode: 'heartbeat' }),
        author: 'some-untrusted-user',
      },
      {
        body: canonicalOwnerMarkerBody({ mode: 'release' }),
        author: 'kurone-kito',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-marker-minimization-backlog',
  );
  assert.match(finding?.detail ?? '', /authoring-owner: 1/);
});

// --- upstream-candidate-marker-label: bidirectional pairing (#2700/#2703) ---

function withUpstreamCandidateMarker(body: string): string {
  return `${body}\n\n<!-- idd-skill-upstream-candidate: true -->`;
}

test('upstream-candidate-marker-label is not applicable when upstreamEscalationEnabled is unset, even with a label/marker mismatch (#2721 review, Codex)', () => {
  const report = auditAuthoredIssue(orphanBody({ score: 4 }), {
    shape: 'orphan',
    labels: ['status:upstream-candidate'],
  });
  assert.equal(
    findingResult(report, 'upstream-candidate-marker-label'),
    'pass',
  );
});

test('upstream-candidate-marker-label is not applicable when upstreamEscalationEnabled is explicitly false', () => {
  const body = withUpstreamCandidateMarker(orphanBody({ score: 4 }));
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: [],
    upstreamEscalationEnabled: false,
  });
  assert.equal(
    findingResult(report, 'upstream-candidate-marker-label'),
    'pass',
  );
});

test('upstream-candidate-marker-label fails when the label is present without the marker', () => {
  const report = auditAuthoredIssue(orphanBody({ score: 4 }), {
    shape: 'orphan',
    labels: ['status:upstream-candidate'],
    upstreamEscalationEnabled: true,
  });
  assert.equal(
    findingResult(report, 'upstream-candidate-marker-label'),
    'fail',
  );
});

test('upstream-candidate-marker-label fails when the marker is present without the label', () => {
  const body = withUpstreamCandidateMarker(orphanBody({ score: 4 }));
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: [],
    upstreamEscalationEnabled: true,
  });
  assert.equal(
    findingResult(report, 'upstream-candidate-marker-label'),
    'fail',
  );
});

test('upstream-candidate-marker-label passes when both the marker and the label are present', () => {
  const body = withUpstreamCandidateMarker(orphanBody({ score: 4 }));
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:upstream-candidate'],
    upstreamEscalationEnabled: true,
  });
  assert.equal(
    findingResult(report, 'upstream-candidate-marker-label'),
    'pass',
  );
});

test('upstream-candidate-marker-label passes when neither the marker nor the label is present (no regression)', () => {
  const report = auditAuthoredIssue(orphanBody({ score: 4 }), {
    shape: 'orphan',
    labels: [],
    upstreamEscalationEnabled: true,
  });
  assert.equal(
    findingResult(report, 'upstream-candidate-marker-label'),
    'pass',
  );
});

test('upstream-candidate-marker-label runs the same way across all three shapes', () => {
  const roadmap = auditAuthoredIssue(
    withUpstreamCandidateMarker(roadmapBody()),
    { shape: 'roadmap', labels: [], upstreamEscalationEnabled: true },
  );
  assert.equal(
    findingResult(roadmap, 'upstream-candidate-marker-label'),
    'fail',
  );

  const child = auditAuthoredIssue(withUpstreamCandidateMarker(childBody()), {
    shape: 'child',
    labels: ['status:upstream-candidate'],
    upstreamEscalationEnabled: true,
  });
  assert.equal(findingResult(child, 'upstream-candidate-marker-label'), 'pass');
});

test('upstream-candidate-marker-label treats a malformed-value marker occurrence as fail-safe absent, not present (#2721 review, Codex)', () => {
  const body = `${orphanBody({ score: 4 })}\n\n<!-- idd-skill-upstream-candidate: false -->`;
  const withLabel = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:upstream-candidate'],
    upstreamEscalationEnabled: true,
  });
  const withLabelFinding = withLabel.findings.find(
    (entry) => entry.id === 'upstream-candidate-marker-label',
  );
  assert.equal(withLabelFinding?.result, 'fail');
  assert.match(withLabelFinding?.detail ?? '', /malformed/);

  const withoutLabel = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: [],
    upstreamEscalationEnabled: true,
  });
  assert.equal(
    findingResult(withoutLabel, 'upstream-candidate-marker-label'),
    'pass',
  );
});

test('upstream-candidate-marker-label treats a value-less marker occurrence as fail-safe absent, not present', () => {
  const body = `${orphanBody({ score: 4 })}\n\n<!-- idd-skill-upstream-candidate: -->`;
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:upstream-candidate'],
    upstreamEscalationEnabled: true,
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'upstream-candidate-marker-label',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /malformed/);
});

test('marker-prefix-consistency flags a wrong-prefix upstream-candidate marker when upstreamEscalationEnabled is true', () => {
  const body = `${orphanBody({ score: 4 })}\n\n<!-- other-prefix-upstream-candidate: true -->`;
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: [],
    upstreamEscalationEnabled: true,
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'marker-prefix-consistency',
  );
  assert.equal(finding?.result, 'fail');
  assert.match(finding?.detail ?? '', /other-prefix-upstream-candidate/);
});

test('marker-prefix-consistency ignores a wrong-prefix upstream-candidate marker when upstreamEscalationEnabled is unset (#2721 review, Codex)', () => {
  const body = `${orphanBody({ score: 4 })}\n\n<!-- other-prefix-upstream-candidate: true -->`;
  const report = auditAuthoredIssue(body, { shape: 'orphan', labels: [] });
  const finding = report.findings.find(
    (entry) => entry.id === 'marker-prefix-consistency',
  );
  assert.equal(finding?.result, 'pass');
});

test('upstream-candidate-marker-label treats a duplicated, agreeing true marker as malformed (#2721 review, Copilot and Codex)', () => {
  const body = `${orphanBody({ score: 4 })}\n\n<!-- idd-skill-upstream-candidate: true -->\n\n<!-- idd-skill-upstream-candidate: true -->`;
  const withLabel = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:upstream-candidate'],
    upstreamEscalationEnabled: true,
  });
  const withLabelFinding = withLabel.findings.find(
    (entry) => entry.id === 'upstream-candidate-marker-label',
  );
  assert.equal(withLabelFinding?.result, 'fail');
  assert.match(withLabelFinding?.detail ?? '', /malformed/);

  const withoutLabel = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: [],
    upstreamEscalationEnabled: true,
  });
  assert.equal(
    findingResult(withoutLabel, 'upstream-candidate-marker-label'),
    'pass',
  );
});

test('authoring-owner-marker-trail rejects an owner marker with a mismatched anchor from the publication generation', () => {
  const report = auditAuthoredIssue(bodyWithPublicationLine(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [
      {
        body: '<!-- idd-skill-authoring-owner: target=kurone-kito/idd-skill#9001; anchor=kurone-kito/idd-skill#DIFFERENT; mode=acquire; owner=owner-tok1; set=set-xyz789; session=sess-1; body-sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; snapshot-sha256=none; supersedes=none -->',
      },
    ],
    journalComments: [publicationIntentComment()],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

// --- self-anchor owner-marker bootstrap exemption (#2681) ---

test('authoring-owner-marker-trail accepts a self-anchored owner marker whose publication anchor is an opaque placeholder equal to its target', () => {
  const body = `<!-- idd-skill-authoring-publication: target=target-abc123; anchor=target-abc123; set=set-xyz789; session=sess-1; token=pub-token1 -->\n\n${orphanBody()}`;
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [
      {
        body: '<!-- idd-skill-authoring-owner: target=kurone-kito/idd-skill#9001; anchor=kurone-kito/idd-skill#9001; mode=acquire; owner=owner-tok1; set=set-xyz789; session=sess-1; body-sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; snapshot-sha256=none; supersedes=none -->',
      },
    ],
    journalComments: [
      {
        body: '<!-- idd-skill-authoring-publication-intent: target=target-abc123; anchor=target-abc123; set=set-xyz789; session=sess-1; token=pub-token1; journal=kurone-kito/idd-skill#9001; issue=kurone-kito/idd-skill#9001; actor=kurone-kito; state=member -->',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
});

test('authoring-owner-marker-trail accepts a self-anchored owner marker whose publication anchor is a distinct opaque placeholder from its target (real-world pattern, #2695-#2697)', () => {
  const body = `<!-- idd-skill-authoring-publication: target=target-8ceaec1ca0d8ed8a; anchor=anchor-02ec8894e3c623fc; set=set-db08cd57f8debd0d; session=sess-1; token=pub-token1 -->\n\n${orphanBody()}`;
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [
      {
        body: '<!-- idd-skill-authoring-owner: target=kurone-kito/idd-skill#9001; anchor=kurone-kito/idd-skill#9001; mode=acquire; owner=owner-tok1; set=set-db08cd57f8debd0d; session=sess-1; body-sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; snapshot-sha256=none; supersedes=none -->',
      },
    ],
    journalComments: [
      {
        body: '<!-- idd-skill-authoring-publication-intent: target=target-8ceaec1ca0d8ed8a; anchor=anchor-02ec8894e3c623fc; set=set-db08cd57f8debd0d; session=sess-1; token=pub-token1; journal=kurone-kito/idd-skill#9001; issue=kurone-kito/idd-skill#9001; actor=kurone-kito; state=member -->',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
});

test('authoring-owner-marker-trail still rejects a non-self-anchored (child) owner marker whose anchor does not match the publication marker', () => {
  const body = `<!-- idd-skill-authoring-publication: target=target-abc123; anchor=kurone-kito/idd-skill#2673; set=set-xyz789; session=sess-1; token=pub-token1 -->\n\n${orphanBody()}`;
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9002,
    newIssue: true,
    comments: [
      {
        // Child issue: target is its own real ref, anchor is a real but
        // *different* (wrong) parent ref -- not self-anchored, so the
        // #2681 exemption must not apply here.
        body: '<!-- idd-skill-authoring-owner: target=kurone-kito/idd-skill#9002; anchor=kurone-kito/idd-skill#9999; mode=acquire; owner=owner-tok1; set=set-xyz789; session=sess-1; body-sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; snapshot-sha256=none; supersedes=none -->',
      },
    ],
    journalComments: [
      {
        body: '<!-- idd-skill-authoring-publication-intent: target=target-abc123; anchor=kurone-kito/idd-skill#2673; set=set-xyz789; session=sess-1; token=pub-token1; journal=kurone-kito/idd-skill#2674; issue=kurone-kito/idd-skill#9002; actor=kurone-kito; state=member -->',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

test('authoring-owner-marker-trail treats a malformed multi-segment publication anchor as opaque, not a real reference (#2681 review, Copilot)', () => {
  // A loose `\S+/\S+#\d+` shape test would misclassify a malformed,
  // multi-segment value like `a/b/c#123` as a real issue reference
  // (two slashes, still ending in `#<digits>`), wrongly disabling the
  // self-anchor exemption. The tightened `[\w.-]+/[\w.-]+#[1-9]\d*`
  // shape -- matching the issueAuthoring.journalIssue schema pattern --
  // correctly treats it as an opaque placeholder instead.
  const body = `<!-- idd-skill-authoring-publication: target=target-abc123; anchor=a/b/c#123; set=set-xyz789; session=sess-1; token=pub-token1 -->\n\n${orphanBody()}`;
  const report = auditAuthoredIssue(body, {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [
      {
        body: '<!-- idd-skill-authoring-owner: target=kurone-kito/idd-skill#9001; anchor=kurone-kito/idd-skill#9001; mode=acquire; owner=owner-tok1; set=set-xyz789; session=sess-1; body-sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; snapshot-sha256=none; supersedes=none -->',
      },
    ],
    journalComments: [
      {
        body: '<!-- idd-skill-authoring-publication-intent: target=target-abc123; anchor=a/b/c#123; set=set-xyz789; session=sess-1; token=pub-token1; journal=kurone-kito/idd-skill#9001; issue=kurone-kito/idd-skill#9001; actor=kurone-kito; state=member -->',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'pass');
});

test('authoring-owner-marker-trail never exempts a child-shaped audit, even when the owner marker falsely claims self-anchoring (#2681 review, Codex)', () => {
  // A `child` issue is anchored to an already-numbered real parent by
  // definition and can never legitimately bootstrap a standalone
  // anchor. Without the shape restriction, a forged or malformed owner
  // marker that merely sets target === anchor could bypass the real
  // parent-anchor binding this check exists to enforce.
  const body = `<!-- idd-skill-authoring-publication: target=target-abc123; anchor=anchor-xyz789; set=set-xyz789; session=sess-1; token=pub-token1 -->\n\n${orphanBody()}`;
  const report = auditAuthoredIssue(body, {
    shape: 'child',
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    newIssue: true,
    comments: [
      {
        // Falsely self-anchored: target === anchor, both this issue's
        // own real ref, even though it is being audited as a child.
        body: '<!-- idd-skill-authoring-owner: target=kurone-kito/idd-skill#9001; anchor=kurone-kito/idd-skill#9001; mode=acquire; owner=owner-tok1; set=set-xyz789; session=sess-1; body-sha256=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; snapshot-sha256=none; supersedes=none -->',
      },
    ],
    journalComments: [
      {
        body: '<!-- idd-skill-authoring-publication-intent: target=target-abc123; anchor=anchor-xyz789; set=set-xyz789; session=sess-1; token=pub-token1; journal=kurone-kito/idd-skill#9001; issue=kurone-kito/idd-skill#9001; actor=kurone-kito; state=member -->',
      },
    ],
  });
  const finding = report.findings.find(
    (entry) => entry.id === 'authoring-owner-marker-trail',
  );
  assert.equal(finding?.result, 'fail');
});

// --- CLI end-to-end: --title forwarding through the compiled binary (#3289) ---
//
// Copilot review (PR #3383): the pre-existing unit tests all call
// auditAuthoredIssue() directly, so the --title CLI flag's own parse/
// forwarding path (parseArgs -> CliArgs.title -> main()'s
// auditAuthoredIssue() call) had no coverage exercising the actual
// generated scripts/audit-authored-issue.mjs artifact. These two tests
// close that gap end to end, mirroring tests/branch-name.test.mts's own
// execFileSync-against-the-built-CLI pattern.

test("the compiled CLI's --title flag makes a title-less body pass triage-title-missing", () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-audit-authored-issue-cli-'));
  try {
    const bodyPath = join(tempRoot, 'draft.md');
    // childBody() minus its own leading "# <title>" line -- a well-formed,
    // otherwise title-less child body.
    writeFileSync(
      bodyPath,
      childBody().replace('# Add a sample child feature\n\n', ''),
    );

    const withTitle = runCli([
      '--shape',
      'child',
      '--title',
      'Add a sample child feature',
      '--body-file',
      bodyPath,
      '--marker-prefix',
      'idd-skill',
    ]);
    const withTitleFinding = withTitle.findings.find(
      (entry) => entry.id === 'triage-title-missing',
    );
    assert.equal(withTitleFinding?.result, 'pass');

    // Negative control, same title-less body, no --title: proves the flag
    // is actually doing the work above, not merely accepted and ignored.
    const withoutTitle = runCli([
      '--shape',
      'child',
      '--body-file',
      bodyPath,
      '--marker-prefix',
      'idd-skill',
    ]);
    const withoutTitleFinding = withoutTitle.findings.find(
      (entry) => entry.id === 'triage-title-missing',
    );
    assert.equal(withoutTitleFinding?.result, 'fail');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('the compiled CLI reads autopilotSuitability.effortL from --config to gate effort-l-ready (#4198)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-effort-l-ready-'));
  try {
    const bodyPath = join(tempRoot, 'draft.md');
    writeFileSync(bodyPath, orphanBody({ effort: 'L' }));
    const refusePath = join(tempRoot, 'refuse.json');
    writeFileSync(
      refusePath,
      JSON.stringify({ autopilotSuitability: { effortL: 'refuse' } }),
    );
    const omittedPath = join(tempRoot, 'omitted.json');
    writeFileSync(omittedPath, JSON.stringify({}));

    const findingWith = (configPath: string) =>
      runCli([
        '--shape',
        'orphan',
        '--body-file',
        bodyPath,
        '--marker-prefix',
        'idd-skill',
        '--config',
        configPath,
      ]).findings.find((entry) => entry.id === 'effort-l-ready');

    assert.equal(findingWith(refusePath)?.result, 'fail');
    assert.equal(findingWith(omittedPath)?.result, 'pass');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('the compiled CLI fails effort-l-ready for an L body when --config is missing or malformed (#4282)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-effort-l-unreadable-'));
  try {
    const bodyPath = join(tempRoot, 'draft.md');
    writeFileSync(bodyPath, orphanBody({ effort: 'L' }));
    const malformedPath = join(tempRoot, 'malformed.json');
    writeFileSync(malformedPath, '{"autopilotSuitability": ');
    const missingPath = join(tempRoot, 'missing.json');

    for (const configPath of [missingPath, malformedPath]) {
      const run = runCliRaw([
        '--shape',
        'orphan',
        '--body-file',
        bodyPath,
        '--marker-prefix',
        'idd-skill',
        '--config',
        configPath,
      ]);
      assert.equal(run.status, 1, configPath);
      const finding = (
        JSON.parse(run.stdout) as {
          findings: { id: string; result: string; detail: string }[];
        }
      ).findings.find((entry) => entry.id === 'effort-l-ready');
      assert.equal(finding?.result, 'fail', configPath);
      assert.ok(finding?.detail.includes(configPath), finding?.detail);
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('the compiled CLI falls back to a leading "# <title>" body line when --title is omitted', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-audit-authored-issue-cli-'));
  try {
    const bodyPath = join(tempRoot, 'draft.md');
    writeFileSync(bodyPath, childBody());

    const result = runCli([
      '--shape',
      'child',
      '--body-file',
      bodyPath,
      '--marker-prefix',
      'idd-skill',
    ]);
    const finding = result.findings.find(
      (entry) => entry.id === 'triage-title-missing',
    );
    assert.equal(finding?.result, 'pass');
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('cleanup evidence clears a confirmed backlog id without changing the owner trail (#3593)', () => {
  const older = canonicalOwnerMarkerBody({ mode: 'acquire' });
  const newer = canonicalOwnerMarkerBody({ mode: 'release' });
  const comments: {
    id: string;
    body: string;
    author: string;
    isMinimized?: boolean;
  }[] = [
    { id: 'IC_old', body: older, author: 'kurone-kito' },
    { id: 'IC_new', body: newer, author: 'kurone-kito' },
  ];
  const base = {
    shape: 'orphan' as const,
    labels: ['status:authoring'],
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    comments,
  };
  const without = auditAuthoredIssue(orphanBody(), base);
  const confirmed = auditAuthoredIssue(orphanBody(), {
    ...base,
    cleanupEvidence: {
      mutations: [
        { subjectId: 'IC_old', status: 'applied', author: 'kurone-kito' },
      ],
    },
  });
  const failed = auditAuthoredIssue(orphanBody(), {
    ...base,
    cleanupEvidence: {
      mutations: [
        {
          subjectId: 'IC_old',
          status: 'failed',
          reason: 'gh-graphql-error: boom',
        },
      ],
    },
  });
  const owner = (report: ReturnType<typeof auditAuthoredIssue>) =>
    report.findings.find(
      (entry) => entry.id === 'authoring-owner-marker-trail',
    );
  const backlog = (report: ReturnType<typeof auditAuthoredIssue>) =>
    report.findings.find(
      (entry) => entry.id === 'authoring-marker-minimization-backlog',
    );
  assert.equal(owner(without)?.detail, owner(confirmed)?.detail);
  assert.equal(owner(without)?.result, 'pass');
  assert.match(backlog(without)?.detail ?? '', /authoring-owner: 1\b/);
  assert.match(backlog(confirmed)?.detail ?? '', /authoring-owner: 0\b/);
  assert.match(backlog(failed)?.detail ?? '', /authoring-owner: 1\b/);
  assert.equal(comments[0]?.isMinimized, undefined);
});

test('cleanup evidence supplies only the matching repository collection (#3593)', () => {
  const older = canonicalOwnerMarkerBody({ mode: 'acquire' });
  const newer = canonicalOwnerMarkerBody({ mode: 'release' });
  const wrongRepo = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    currentRepo: 'kurone-kito/idd-skill',
    issueNumber: 9001,
    cleanupEvidence: {
      collections: [
        {
          owner: 'other',
          repo: 'idd-skill',
          issue: 9001,
          comments: [
            { id: 'IC_old', body: older },
            { id: 'IC_new', body: newer },
          ],
        },
      ],
    },
  });
  const matched = auditAuthoredIssue(orphanBody(), {
    shape: 'orphan',
    labels: ['status:authoring'],
    currentRepo: 'Kurone-Kito/IDD-Skill',
    issueNumber: 9001,
    cleanupEvidence: {
      collections: [
        {
          owner: 'other',
          repo: 'idd-skill',
          issue: 9001,
          comments: [
            { id: 'IC_other', body: older },
            { id: 'IC_other_new', body: newer },
          ],
        },
        {
          owner: 'kurone-kito',
          repo: 'idd-skill',
          issue: 9001,
          comments: [
            { id: 'IC_old', body: older, author: 'kurone-kito' },
            { id: 'IC_new', body: newer, author: 'kurone-kito' },
          ],
        },
      ],
      mutations: [
        {
          subjectId: 'IC_old',
          status: 'skipped',
          reason: 'already-minimized',
        },
      ],
    },
  });
  const backlogOf = (report: ReturnType<typeof auditAuthoredIssue>) =>
    report.findings.find(
      (entry) => entry.id === 'authoring-marker-minimization-backlog',
    )?.detail ?? '';
  const ownerOf = (report: ReturnType<typeof auditAuthoredIssue>) =>
    report.findings.find(
      (entry) => entry.id === 'authoring-owner-marker-trail',
    );
  assert.match(backlogOf(wrongRepo), /not applicable/);
  assert.match(backlogOf(matched), /authoring-owner: 0\b/);
  assert.match(ownerOf(matched)?.detail ?? '', /no comment data supplied/);
});

test('readCleanupEvidenceFile normalizes an author object to its login (#3593)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-cleanup-evidence-'));
  const path = join(dir, 'evidence.json');
  try {
    writeFileSync(
      path,
      JSON.stringify({
        collections: [
          {
            owner: 'acme',
            repo: 'widget',
            issue: 7,
            comments: [
              { id: 'IC_1', body: 'hello', author: { login: 'trusted-bot' } },
              { id: 'IC_2', body: 'plain', author: 'kept-login' },
              { id: 'IC_3', body: 'unknown', author: 12 },
            ],
          },
        ],
        mutations: [
          {
            subjectId: 'IC_1',
            status: 'applied',
            author: { login: 'trusted-bot' },
          },
        ],
      }),
    );
    const evidence = readCleanupEvidenceFile(path);
    assert.equal(evidence.collections?.[0]?.comments[0]?.author, 'trusted-bot');
    assert.equal(evidence.collections?.[0]?.comments[1]?.author, 'kept-login');
    assert.equal(evidence.collections?.[0]?.comments[2]?.author, undefined);
    assert.equal(evidence.mutations?.[0]?.author, 'trusted-bot');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('cleanup evidence CLI accepts direct and complete sweep report inputs (#3740)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-cleanup-evidence-shapes-'));
  try {
    const bodyPath = join(tempRoot, 'issue.md');
    const directPath = join(tempRoot, 'direct.json');
    const reportPath = join(tempRoot, 'sweep-report.json');
    const unconfirmedPath = join(tempRoot, 'unconfirmed.json');
    // The CLI pairs the journal collection with the issue that
    // issueAuthoring.journalIssue names in the repository config (the CLI
    // runs from the repository root), so read the owner, repository, and
    // number from that reference instead of repeating them: a journal
    // rotation, even to another repository, then leaves this test alone
    // (#6038). The pattern is the schema's own for a journal reference.
    const journalRef = JSON.parse(
      readFileSync(join(REPO_ROOT, '.github/idd/config.json'), 'utf8'),
    ).issueAuthoring?.journalIssue;
    const journalMatch = /^([\w.-]+)\/([\w.-]+)#([1-9][0-9]*)$/.exec(
      journalRef,
    );
    assert.ok(
      journalMatch,
      `journalIssue ${journalRef} is not an owner/repo#number reference`,
    );
    const [, journalOwner, journalRepo, journalNumber] = journalMatch;
    const evidence = {
      collections: [
        {
          owner: 'kurone-kito',
          repo: 'idd-skill',
          issue: 9001,
          comments: [
            {
              id: 'IC_old',
              body: canonicalOwnerMarkerBody({ mode: 'acquire' }),
              author: 'kurone-kito',
            },
            {
              id: 'IC_new',
              body: canonicalOwnerMarkerBody({ mode: 'release' }),
              author: 'kurone-kito',
            },
          ],
        },
        {
          owner: journalOwner,
          repo: journalRepo,
          issue: Number(journalNumber),
          comments: [],
        },
      ],
      mutations: [
        { subjectId: 'IC_old', status: 'applied', author: 'kurone-kito' },
      ],
    };
    writeFileSync(bodyPath, orphanBody());
    writeFileSync(directPath, JSON.stringify(evidence));
    writeFileSync(
      unconfirmedPath,
      JSON.stringify({ ...evidence, mutations: [] }),
    );
    writeFileSync(
      reportPath,
      JSON.stringify({
        mode: 'apply',
        classifier: 'matchCanonicalAuthoringMarkerFamily',
        markerPrefix: 'idd-skill',
        trustedMarkerActors: ['kurone-kito'],
        trustedMarkerActorsSource: 'flag',
        issues: [],
        families: {},
        items: [],
        cleanupEvidence: evidence,
      }),
    );

    const baseArgs = [
      '--shape',
      'orphan',
      '--body-file',
      bodyPath,
      '--marker-prefix',
      'idd-skill',
      '--current-repo',
      'kurone-kito/idd-skill',
      '--issue',
      '9001',
      '--label',
      'status:authoring',
      '--trusted-marker-logins',
      'kurone-kito',
    ];
    const runWithEvidence = (path: string) =>
      runCli([...baseArgs, '--cleanup-evidence-file', path]).findings.find(
        (entry) => entry.id === 'authoring-marker-minimization-backlog',
      );
    const direct = runWithEvidence(directPath);
    const wrapped = runWithEvidence(reportPath);
    const unconfirmed = runWithEvidence(unconfirmedPath);

    assert.equal(direct?.result, 'pass');
    assert.equal(wrapped?.result, 'pass');
    assert.match(direct?.detail ?? '', /authoring-owner: 0\b/);
    assert.match(direct?.detail ?? '', /authoring-publication-intent: 0\b/);
    assert.doesNotMatch(direct?.detail ?? '', /not applicable/);
    assert.equal(wrapped?.detail, direct?.detail);
    assert.match(unconfirmed?.detail ?? '', /authoring-owner: 1\b/);
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('cleanup evidence CLI rejects unrecognized, malformed, and conflicting forms (#3740)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-cleanup-evidence-invalid-'));
  try {
    const bodyPath = join(tempRoot, 'issue.md');
    const evidencePath = join(tempRoot, 'evidence.json');
    writeFileSync(bodyPath, orphanBody());
    const args = [
      '--shape',
      'orphan',
      '--body-file',
      bodyPath,
      '--marker-prefix',
      'idd-skill',
      '--current-repo',
      'kurone-kito/idd-skill',
      '--issue',
      '9001',
      '--label',
      'status:authoring',
      '--cleanup-evidence-file',
      evidencePath,
    ];
    const invalidInputs = [
      ['unrecognized', { mode: 'apply' }],
      ['missing direct array', { collections: [] }],
      [
        'non-array wrapped field',
        { cleanupEvidence: { collections: [], mutations: null } },
      ],
      ['malformed collection', { collections: [null], mutations: [] }],
      [
        'conflicting forms',
        {
          collections: [],
          mutations: [],
          cleanupEvidence: {
            collections: [
              { owner: 'other', repo: 'repo', issue: 1, comments: [] },
            ],
            mutations: [],
          },
        },
      ],
    ] as const;

    for (const [name, input] of invalidInputs) {
      writeFileSync(evidencePath, JSON.stringify(input));
      const result = runCliRaw(args);
      assert.equal(result.error, undefined, `${name}: CLI process starts`);
      assert.notEqual(
        result.status,
        0,
        `${name}: CLI rejects invalid evidence`,
      );
      assert.match(
        result.stderr ?? '',
        /expected either.*collections.*mutations/s,
        `${name}: diagnostic names the supported evidence shapes`,
      );
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

// The carrier scan needs markdown-it. The bare-node lint lane installs no
// dependencies, so the carrier group skips with a reason there and runs in
// the installed lanes (#4250 review, Copilot and CodeRabbit).
const CARRIER_SCAN_SKIP = markdownItAvailable()
  ? false
  : 'markdown-it is not installed (bare-node lane)';

function carrierTest(name: string, fn: () => void): void {
  test(name, { skip: CARRIER_SCAN_SKIP }, fn);
}

carrierTest(
  'effort-candidate-file-limit is not applicable to a draft carrier body at any count (#4434)',
  () => {
    const body = `${roadmapBody()}\n\n${effortFooter('S')}`;
    assert.equal(effortLimitResult(body, { shape: 'carrier' }), 'pass');
  },
);

carrierTest(
  'effort-l-ready leaves a draft carrier out of the unreadable-config failure (#4282)',
  () => {
    const carrier = [carrierBody(), effortFooter('L')].join('\n\n');
    const result = effortLReadyResult(carrier, {
      shape: 'carrier',
      unreadableConfigPath: '/repo/config/missing.json',
    });
    assert.equal(result.result, 'pass');
    assert.match(result.detail, /draft carrier/);
  },
);

// --- Draft-carrier shape (#4250) -------------------------------------------

const CARRIER_MARKER = '<!-- idd-skill-draft-carrier: v1 -->';

// A draft whose body carries every marker, footer, and dependency line the
// carrier checks must ignore, plus a nested fence. The outer fence has four
// backticks so the three-backtick fence stays inside the draft.
const CARRIER_DRAFT_BODY = [
  '# Follow-up A',
  '',
  'Background text.',
  '',
  '<!-- idd-skill-autopilot-suitability: 4 -->',
  '_Autopilot suitability: 4 / 5 -- higher is more autopilot-suitable._',
  '',
  'Blocked by #99',
  '',
  '<!-- idd-skill-authoring-bucket: needs-decision -->',
  '',
  '```text',
  'nested fence inside the draft',
  '```',
].join('\n');

const CARRIER_DRAFTS = [
  '### Follow-up A',
  '',
  'Review: reviewed',
  'Shape: child',
  '',
  '````md',
  CARRIER_DRAFT_BODY,
  '````',
  '',
  '### Follow-up B',
  '',
  'Review: not reviewed',
  'Shape: orphan',
  '',
  '```md',
  '# Follow-up B',
  '```',
].join('\n');

function carrierBody({
  marker = CARRIER_MARKER,
  release = [],
  drafts = CARRIER_DRAFTS,
  ledger = true,
  intro = 'Holds drafts that cannot yet be published as their final issues.',
}: {
  marker?: string;
  release?: readonly string[];
  drafts?: string;
  ledger?: boolean;
  intro?: string;
} = {}): string {
  return [
    '# Draft carrier for the follow-ups',
    '',
    marker,
    '',
    intro,
    '',
    '## Release condition',
    '',
    ...release,
    '',
    '## Drafts',
    '',
    drafts,
    '',
    ...(ledger ? ['## Review ledger', '', '- Follow-up A: reviewed.'] : []),
  ].join('\n');
}

function carrierAudit(
  body: string,
  options: { labels?: readonly string[]; authoringOnlyLabelName?: string } = {},
) {
  return auditAuthoredIssue(body, {
    shape: 'carrier',
    markerPrefix: 'idd-skill',
    labels: ['status:authoring-only'],
    ...options,
  });
}

function carrierFinding(
  body: string,
  id: string,
  options: { labels?: readonly string[]; authoringOnlyLabelName?: string } = {},
) {
  return carrierAudit(body, options).findings.find(
    (finding) => finding.id === id,
  );
}

carrierTest(
  'a well-formed draft carrier passes every check, with an empty or a one-line release condition (#4250)',
  () => {
    for (const release of [[], ['Blocked by #12']]) {
      const audit = carrierAudit(carrierBody({ release }));
      assert.equal(
        audit.passed,
        true,
        JSON.stringify(audit.findings.filter((f) => f.result === 'fail')),
      );
    }
    assert.match(
      carrierFinding(carrierBody(), 'carrier-release-condition')?.detail ?? '',
      /empty/u,
    );
    assert.equal(
      carrierAudit(carrierBody({ release: ['Blocked by #12'] })).passed,
      true,
    );
    // The same body under CRLF line endings: fence offsets must still map to
    // the right lines.
    assert.equal(
      carrierAudit(
        carrierBody({ release: ['Blocked by #12'] }).replace(/\n/g, '\r\n'),
      ).passed,
      true,
    );
    // The carrier findings never appear for another shape.
    const child = auditAuthoredIssue(childBody(), { shape: 'child' });
    assert.equal(
      child.findings.some((finding) => finding.id.startsWith('carrier-')),
      false,
    );
  },
);

carrierTest(
  'carrier-marker fails without the marker, with two markers, or with a value other than v1 (#4250)',
  () => {
    const cases: [string, string][] = [
      ['no marker', carrierBody({ marker: '' })],
      [
        'two markers',
        carrierBody({ marker: `${CARRIER_MARKER}\n\n${CARRIER_MARKER}` }),
      ],
      [
        'value v2',
        carrierBody({ marker: '<!-- idd-skill-draft-carrier: v2 -->' }),
      ],
    ];
    for (const [label, body] of cases) {
      assert.equal(
        carrierFinding(body, 'carrier-marker')?.result,
        'fail',
        `carrier-marker: ${label}`,
      );
    }
    assert.equal(
      carrierFinding(carrierBody(), 'carrier-marker')?.result,
      'pass',
    );
  },
);

carrierTest(
  'marker-prefix-consistency fails a draft-carrier marker with the wrong prefix (#4250)',
  () => {
    const body = carrierBody({
      marker: '<!-- other-draft-carrier: v1 -->',
    });
    assert.equal(
      carrierFinding(body, 'marker-prefix-consistency')?.result,
      'fail',
    );
  },
);

carrierTest(
  'required-headings requires the Release condition, Drafts, and Review ledger headings (#4250)',
  () => {
    const body = carrierBody();
    for (const heading of [
      '## Release condition',
      '## Drafts',
      '## Review ledger',
    ]) {
      const renamed = body.replace(heading, '## Renamed section');
      assert.equal(
        carrierFinding(renamed, 'required-headings')?.result,
        'fail',
        heading,
      );
    }
  },
);

carrierTest(
  'carrier-release-condition accepts Blocked by declarations and lists only the parsed references (#4250)',
  () => {
    // The #99 reference sits inside the fenced draft and never counts.
    const finding = carrierFinding(
      carrierBody({ release: ['Blocked by #12', '#13'] }),
      'carrier-release-condition',
    );
    assert.equal(finding?.result, 'pass');
    assert.equal(finding?.detail, 'release condition references #12, #13');
  },
);

carrierTest(
  'carrier-release-condition rejects a non-dependency line, a Depends on line, or a stray Blocked by or Depends on line (#4250)',
  () => {
    const cases: [string, string][] = [
      [
        'prose in the section',
        carrierBody({ release: ['We wait for the rollout.'] }),
      ],
      [
        'a Depends on line in the section',
        carrierBody({ release: ['Depends on #12'] }),
      ],
      [
        'prose after a declaration',
        carrierBody({ release: ['Blocked by #12', 'after the rollout'] }),
      ],
      [
        'a Blocked by line outside the section',
        carrierBody({ intro: 'Blocked by #5\n\nHolds drafts.' }),
      ],
      [
        'a Depends on line outside code',
        carrierBody({ intro: 'Depends on #5\n\nHolds drafts.' }),
      ],
    ];
    for (const [label, body] of cases) {
      assert.equal(
        carrierFinding(body, 'carrier-release-condition')?.result,
        'fail',
        label,
      );
    }
  },
);

carrierTest(
  'a draft carrier cannot hide its headings or Review line inside an HTML comment (#4250)',
  () => {
    // The release and ledger headings sit inside one multiline comment that
    // runs through the drafts. They are not visible structure, so the
    // carrier must fail required-headings rather than read them as present.
    const hiddenHeadings = carrierBody()
      .replace('## Release condition', '<!--\n## Release condition')
      .replace('## Review ledger', '## Review ledger\n-->');
    assert.equal(
      carrierFinding(hiddenHeadings, 'required-headings')?.result,
      'fail',
    );
    // Every required heading, a draft subsection, and the Review and Shape
    // lines sit only inside one multiline comment: none of it is visible.
    const commentedWhole = [
      '# Draft carrier for the follow-ups',
      '',
      CARRIER_MARKER,
      '',
      '<!--',
      '## Release condition',
      '',
      '## Drafts',
      '',
      CARRIER_DRAFTS,
      '',
      '## Review ledger',
      '-->',
    ].join('\n');
    assert.equal(
      carrierFinding(commentedWhole, 'required-headings')?.result,
      'fail',
    );
    const commentedReview = carrierBody().replace(
      'Review: reviewed',
      '<!--\nReview: reviewed\n-->',
    );
    assert.equal(
      carrierFinding(commentedReview, 'carrier-drafts')?.result,
      'fail',
    );
  },
);

carrierTest(
  'suitability-marker fails a carrier with a visible footer and no hidden marker (#4250)',
  () => {
    const body = carrierBody({
      intro: 'Holds drafts.\n\n_Autopilot suitability: 4 / 5 -- x_',
    });
    assert.equal(carrierFinding(body, 'suitability-marker')?.result, 'fail');
  },
);

carrierTest(
  'carrier-release-condition accepts a comma-wrapped Blocked by list (#4250)',
  () => {
    const finding = carrierFinding(
      carrierBody({ release: ['Blocked by #12,', '#13'] }),
      'carrier-release-condition',
    );
    assert.equal(finding?.result, 'pass');
    assert.equal(finding?.detail, 'release condition references #12, #13');
  },
);

carrierTest(
  'carrier-release-condition rejects a Blocked by line followed by prose (#4250)',
  () => {
    const finding = carrierFinding(
      carrierBody({ release: ['Blocked by #12 because rollout is pending'] }),
      'carrier-release-condition',
    );
    assert.equal(finding?.result, 'fail');
    assert.match(finding?.detail ?? '', /trailing text/u);
  },
);

carrierTest(
  'a commented-out visible footer line does not fail a draft carrier, but a hidden marker still does (#4250)',
  () => {
    const commentedFooter = carrierBody({
      intro:
        'Holds drafts.\n\n<!--\n_Effort: M -- x\n_Autopilot suitability: 4 / 5 -- x\n-->',
    });
    assert.equal(
      carrierFinding(commentedFooter, 'carrier-forbidden-markers')?.result,
      'pass',
    );
    const hiddenMarker = carrierBody({
      intro: 'Holds drafts.\n\n<!-- idd-skill-effort: M -->',
    });
    assert.equal(
      carrierFinding(hiddenMarker, 'carrier-forbidden-markers')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a draft fence inside a list item or a blockquote is not a top-level draft (#4250)',
  () => {
    const listDraft = CARRIER_DRAFTS.replace(
      '```md\n# Follow-up B\n```',
      '- item\n\n  ```md\n  # Follow-up B\n  ```',
    );
    assert.equal(
      carrierFinding(carrierBody({ drafts: listDraft }), 'carrier-drafts')
        ?.result,
      'fail',
      'list continuation',
    );
    const quotedDraft = CARRIER_DRAFTS.replace(
      '```md\n# Follow-up B\n```',
      '> ```md\n> # Follow-up B\n> ```',
    );
    assert.equal(
      carrierFinding(carrierBody({ drafts: quotedDraft }), 'carrier-drafts')
        ?.result,
      'fail',
      'blockquote',
    );
  },
);

carrierTest(
  'a fence indented one to three columns after prose is still a top-level draft (#4250)',
  () => {
    const indentedDraft = CARRIER_DRAFTS.replace(
      '```md\n# Follow-up B\n```',
      '   ```md\n   # Follow-up B\n   ```',
    );
    assert.equal(
      carrierFinding(carrierBody({ drafts: indentedDraft }), 'carrier-drafts')
        ?.result,
      'pass',
    );
  },
);

carrierTest(
  'a multiline inline code span hides nothing mid-line, but a line-start comment opener inside it still hides what follows (#4250)',
  () => {
    // GitHub renders the mid-line opener as code, so the headings stay visible.
    const midLine = carrierBody({
      intro: 'Holds `drafts <!--\nthat` cannot yet be published.',
    });
    assert.equal(
      carrierFinding(midLine, 'required-headings')?.result,
      'pass',
      'mid-line, the span is code',
    );
    // GitHub renders a line-start opener as a comment that swallows the rest.
    const lineStart = carrierBody({
      intro: 'Holds `drafts\n<!--\nthat` cannot yet be published.',
    });
    assert.equal(
      carrierFinding(lineStart, 'required-headings')?.result,
      'fail',
      'at a line start, the opener is a comment',
    );
  },
);

carrierTest(
  'an invalid-reference Depends on or Blocked by line outside the release section fails (#4250)',
  () => {
    for (const line of [
      'Depends on rollout pending',
      'Blocked by rollout pending',
      '- Depends on rollout pending',
    ]) {
      assert.equal(
        carrierFinding(
          carrierBody({ intro: `Holds drafts.\n\n${line}` }),
          'carrier-release-condition',
        )?.result,
        'fail',
        line,
      );
    }
  },
);

carrierTest(
  'an escaped comment opener is an example, not a live marker, and an even backslash run stays live (#4250)',
  () => {
    const exampleOnly = carrierBody({
      marker: '',
      intro: 'Quote the marker as \\<!-- idd-skill-draft-carrier: v1 -->.',
    });
    assert.equal(carrierFinding(exampleOnly, 'carrier-marker')?.result, 'fail');
    const forbiddenExample = carrierBody({
      intro: 'Holds drafts.\n\nQuote it as \\<!-- idd-skill-effort: M -->.',
    });
    assert.equal(
      carrierFinding(forbiddenExample, 'carrier-forbidden-markers')?.result,
      'pass',
    );
    const evenRun = carrierBody({
      intro: 'Holds drafts.\n\n\\\\<!-- idd-skill-effort: M -->',
    });
    assert.equal(
      carrierFinding(evenRun, 'carrier-forbidden-markers')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a visible footer inside a list or blockquote container still fails a draft carrier (#4250)',
  () => {
    for (const line of [
      '> _Effort: M -- x',
      '- _Autopilot suitability: 4 / 5 -- x',
      '> - _Effort: M -- x',
    ]) {
      assert.equal(
        carrierFinding(
          carrierBody({ intro: `Holds drafts.\n\n${line}` }),
          'carrier-forbidden-markers',
        )?.result,
        'fail',
        line,
      );
    }
  },
);

carrierTest(
  'a fence under an indented list marker is list content, and a fence under a numbered item at a lower indent is top-level (#4250)',
  () => {
    // Codex: a one-column indented `-` item owns a three-column fence.
    const indentedMarker = CARRIER_DRAFTS.replace(
      '```md\n# Follow-up B\n```',
      ' - wrapper\n\n   ```md\n   # Follow-up B\n   ```',
    );
    assert.equal(
      carrierFinding(carrierBody({ drafts: indentedMarker }), 'carrier-drafts')
        ?.result,
      'fail',
      'indented list marker owns the fence',
    );
    // A `1.` item's content starts at column three, so a two-column fence
    // after it is outside the item and top-level.
    const numberedLowerIndent = CARRIER_DRAFTS.replace(
      '```md\n# Follow-up B\n```',
      '1. wrapper\n\n  ```md\n  # Follow-up B\n  ```',
    );
    assert.equal(
      carrierFinding(
        carrierBody({ drafts: numberedLowerIndent }),
        'carrier-drafts',
      )?.result,
      'pass',
      'a two-column fence is outside a three-column numbered item',
    );
  },
);

carrierTest(
  'a comment opened after an even run of backslashes hides carrier structure, and an odd run does not (#4250)',
  () => {
    // `\\<!--` is an escaped backslash followed by a live comment opener.
    const evenRun = carrierBody()
      .replace('## Release condition', '\\\\<!--\n## Release condition')
      .replace('## Review ledger', '## Review ledger\n-->');
    // GitHub renders an unclosed opener before a heading as text, and a comment
    // cannot span a heading, so the heading stays visible (checked with the
    // GitHub markdown API).
    assert.equal(carrierFinding(evenRun, 'required-headings')?.result, 'pass');
    // Inside one paragraph, the even run opens a live comment that counts.
    const evenMarker = carrierBody({
      intro: 'Holds drafts.\n\n\\\\<!-- idd-skill-effort: M -->',
    });
    assert.equal(
      carrierFinding(evenMarker, 'carrier-forbidden-markers')?.result,
      'fail',
    );
    // `\<!--` is an escaped opener, so nothing is hidden and the headings stay.
    const oddRun = carrierBody()
      .replace('## Release condition', '\\<!--\n## Release condition')
      .replace('## Review ledger', '## Review ledger\n-->');
    assert.equal(carrierFinding(oddRun, 'required-headings')?.result, 'pass');
  },
);

carrierTest(
  'a heading inside a raw HTML block is not carrier structure (#4250)',
  () => {
    const body = carrierBody().replace(
      '## Release condition',
      '<div>\n## Release condition\n</div>',
    );
    assert.equal(carrierFinding(body, 'required-headings')?.result, 'fail');
  },
);

carrierTest(
  'escaped marker examples do not trip the existing marker checks on a carrier (#4250)',
  () => {
    const body = carrierBody({
      intro:
        'Holds drafts.\n\nQuote \\<!-- other-draft-carrier: v1 --> and \\<!-- idd-skill-blocked-by: example -->.',
    });
    assert.equal(
      carrierFinding(body, 'marker-prefix-consistency')?.result,
      'pass',
    );
    assert.equal(
      carrierFinding(body, 'dependency-marker-rule')?.result,
      'pass',
    );
  },
);

carrierTest(
  'dependency lines and footers inside a raw HTML block still count, though its headings do not (#4250)',
  () => {
    const dependency = carrierBody({
      intro: 'Holds drafts.\n\n<div>\nDepends on #5\n</div>',
    });
    assert.equal(
      carrierFinding(dependency, 'carrier-release-condition')?.result,
      'fail',
    );
    const footer = carrierBody({
      intro: 'Holds drafts.\n\n<div>\n_Effort: M -- x\n</div>',
    });
    assert.equal(
      carrierFinding(footer, 'carrier-forbidden-markers')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a Depends on or Blocked by line behind nested list and blockquote markers counts outside the release condition (#4250)',
  () => {
    for (const line of [
      '- > Depends on #5',
      '- - Blocked by #5',
      '> - > Blocked by #5',
    ]) {
      assert.equal(
        carrierFinding(
          carrierBody({ intro: `Holds drafts.\n\n${line}` }),
          'carrier-release-condition',
        )?.result,
        'fail',
        line,
      );
    }
  },
);

carrierTest(
  'a fence-looking line inside a raw HTML block does not mask the dependency or footer text after it (#4250)',
  () => {
    const body = carrierBody({
      intro:
        'Holds drafts.\n\n<div>\n```\nDepends on #5\n_Effort: M -- x\n</div>',
    });
    assert.equal(
      carrierFinding(body, 'carrier-release-condition')?.result,
      'fail',
    );
    assert.equal(
      carrierFinding(body, 'carrier-forbidden-markers')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a comment indented inside a raw HTML block hides its text from the carrier checks (#4250)',
  () => {
    const footer = carrierBody({
      intro: 'Holds drafts.\n\n<div>\n    <!--\n_Effort: M -- x\n-->\n</div>',
    });
    assert.equal(
      carrierFinding(footer, 'carrier-forbidden-markers')?.result,
      'pass',
    );
    const dependency = carrierBody({
      intro: 'Holds drafts.\n\n<div>\n    <!-- Depends on #5 -->\n</div>',
    });
    assert.equal(
      carrierFinding(dependency, 'carrier-release-condition')?.result,
      'pass',
    );
  },
);

carrierTest(
  'a fence-looking line inside a comment does not mask a live marker after it (#4250)',
  () => {
    const effort = carrierBody({
      intro: 'Holds drafts.\n\n<!--\n```\n-->\n\n<!-- idd-skill-effort: M -->',
    });
    assert.equal(
      carrierFinding(effort, 'carrier-forbidden-markers')?.result,
      'fail',
    );
    const wrongPrefix = carrierBody({
      intro:
        'Holds drafts.\n\n<!--\n```\n-->\n\n<!-- other-draft-carrier: v1 -->',
    });
    assert.equal(
      carrierFinding(wrongPrefix, 'marker-prefix-consistency')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a heading inside a list item is list content, not a carrier section or subsection (#4250)',
  () => {
    const nestedSection = carrierBody().replace(
      '## Drafts',
      '- wrapper\n  ## Drafts',
    );
    assert.equal(
      carrierFinding(nestedSection, 'required-headings')?.result,
      'fail',
    );
    const nestedSubsection = carrierBody({
      drafts:
        '- wrapper\n  ### Fake\n\n  Review: reviewed\n  Shape: child\n\n```md\n# x\n```',
    });
    assert.equal(
      carrierFinding(nestedSubsection, 'carrier-drafts')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a fence-looking line inside raw HTML does not mask a live marker after it (#4250)',
  () => {
    const body = carrierBody({
      intro:
        'Holds drafts.\n\n<div>\n```\n<!-- idd-skill-effort: M -->\n</div>',
    });
    assert.equal(
      carrierFinding(body, 'carrier-forbidden-markers')?.result,
      'fail',
    );
  },
);

carrierTest(
  'an inline code span that starts at a fence closer does not hide a live marker after it (#4250)',
  () => {
    const drafts = `${CARRIER_DRAFTS}\n\nSee ${'```'} marks.\n\n<!-- idd-skill-effort: M -->`;
    assert.equal(
      carrierFinding(carrierBody({ drafts }), 'carrier-forbidden-markers')
        ?.result,
      'fail',
    );
  },
);

carrierTest(
  'a dependency keyword behind a task-list checkbox counts outside the release condition (#4250)',
  () => {
    for (const line of ['- [ ] Depends on #5', '- [x] Blocked by #5']) {
      assert.equal(
        carrierFinding(
          carrierBody({ intro: `Holds drafts.\n\n${line}` }),
          'carrier-release-condition',
        )?.result,
        'fail',
        line,
      );
    }
  },
);

carrierTest(
  'draft-carrier is a carrier-only marker suffix, so a child body quoting another prefix is unchanged (#4250)',
  () => {
    const quoted = `${childBody()}\n\n<!-- other-draft-carrier: v1 -->`;
    assert.equal(
      auditAuthoredIssue(quoted, {
        shape: 'child',
        markerPrefix: 'idd-skill',
      }).findings.find((finding) => finding.id === 'marker-prefix-consistency')
        ?.result,
      'pass',
    );
    const carrierQuoted = carrierBody({
      intro: 'Holds drafts.\n\n<!-- other-draft-carrier: v1 -->',
    });
    assert.equal(
      carrierFinding(carrierQuoted, 'marker-prefix-consistency')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a fenced draft in the Drafts prelude, before the first ### subsection, fails carrier-drafts (#4250)',
  () => {
    const drafts = `${'```md\n# Untracked\n```'}\n\n${CARRIER_DRAFTS}`;
    assert.equal(
      carrierFinding(carrierBody({ drafts }), 'carrier-drafts')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a task-list checkbox before a footer does not hide it from the carrier checks (#4250)',
  () => {
    for (const line of [
      '- [ ] _Effort: M -- x',
      '- [x] _Autopilot suitability: 4 / 5 -- x',
    ]) {
      assert.equal(
        carrierFinding(
          carrierBody({ intro: `Holds drafts.\n\n${line}` }),
          'carrier-forbidden-markers',
        )?.result,
        'fail',
        line,
      );
    }
  },
);

carrierTest(
  'a malformed comment opener does not blank the text up to a later closer (#4250)',
  () => {
    // `<!-- bad --` is not a comment (its text contains --), so the Depends on
    // line between it and the closer stays visible and counts.
    const body = carrierBody({
      intro: 'Holds drafts <!-- bad --\nDepends on #5\n--> <!-- ok -->.',
    });
    assert.equal(
      carrierFinding(body, 'carrier-release-condition')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a backtick inside a comment does not pair with a later backtick and hide a marker (#4250)',
  () => {
    // The leftmost construct is the comment, so the second comment is live and
    // the lone backtick after it is literal text (CommonMark's leftmost rule).
    const body = carrierBody({
      intro: 'Intro <!-- ` --> <!-- idd-skill-effort: M --> `',
    });
    assert.equal(
      carrierFinding(body, 'carrier-forbidden-markers')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a backtick inside a raw HTML tag does not open a code span that hides a footer (#4250)',
  () => {
    const body = carrierBody({
      intro: 'Start <span title="`">x</span> then `y`\n_Effort: M -- x_',
    });
    assert.equal(
      carrierFinding(body, 'carrier-forbidden-markers')?.result,
      'fail',
    );
  },
);

carrierTest(
  'a closing-hash ## Drafts ## heading counts as a second Drafts section (#4250)',
  () => {
    const body = `${carrierBody()}\n## Drafts ##\n\n### Follow-up C\n\nReview: reviewed\nShape: child\n`;
    assert.equal(carrierFinding(body, 'carrier-drafts')?.result, 'fail');
  },
);

carrierTest(
  'a second ## Drafts or ## Release condition heading fails rather than hiding unchecked drafts (#4250)',
  () => {
    const secondDrafts = `${carrierBody()}\n## Drafts\n\n### Follow-up C\n\nReview: reviewed\nShape: child\n`;
    assert.equal(
      carrierFinding(secondDrafts, 'carrier-drafts')?.result,
      'fail',
    );
    const secondRelease = `${carrierBody()}\n## Release condition\n\n`;
    assert.equal(
      carrierFinding(secondRelease, 'carrier-release-condition')?.result,
      'fail',
    );
  },
);

carrierTest(
  'carrier-drafts requires one Review line, one Shape line, and one fenced draft per subsection (#4250)',
  () => {
    const cases: [string, string][] = [
      ['no Review line', CARRIER_DRAFTS.replace('Review: reviewed\n', '')],
      [
        'another Review value',
        CARRIER_DRAFTS.replace('Review: reviewed', 'Review: maybe'),
      ],
      [
        'another Shape value',
        CARRIER_DRAFTS.replace('Shape: child', 'Shape: epic'),
      ],
      [
        'no fenced draft',
        CARRIER_DRAFTS.replace(
          '```md\n# Follow-up B\n```',
          'Follow-up B has no draft yet.',
        ),
      ],
    ];
    for (const [label, drafts] of cases) {
      assert.equal(
        carrierFinding(carrierBody({ drafts }), 'carrier-drafts')?.result,
        'fail',
        label,
      );
    }
    assert.equal(
      carrierFinding(carrierBody(), 'carrier-drafts')?.result,
      'pass',
    );
  },
);

carrierTest(
  'carrier-forbidden-markers fails each suitability, effort, roadmap-id, blocked-by, or bucket marker or footer outside code (#4250)',
  () => {
    const forbidden = [
      '<!-- idd-skill-autopilot-suitability: 4 -->',
      '_Autopilot suitability: 4 / 5 -- higher is more autopilot-suitable._',
      '<!-- idd-skill-effort: M -->',
      '_Effort: M -- author-estimated size._',
      '<!-- idd-skill-roadmap-id: example -->',
      '<!-- idd-skill-blocked-by: example -->',
      '<!-- idd-skill-authoring-bucket: needs-decision -->',
    ];
    for (const snippet of forbidden) {
      const body = carrierBody({ intro: `Holds drafts.\n\n${snippet}` });
      assert.equal(
        carrierFinding(body, 'carrier-forbidden-markers')?.result,
        'fail',
        snippet,
      );
    }
    // The same markers inside the fenced draft never count.
    assert.equal(
      carrierFinding(carrierBody(), 'carrier-forbidden-markers')?.result,
      'pass',
    );
  },
);

carrierTest(
  'suitability-marker and dependency-marker-rule reject a carrier that carries those markers (#4250)',
  () => {
    const withSuitability = carrierBody({
      intro: 'Holds drafts.\n\n<!-- idd-skill-autopilot-suitability: 4 -->',
    });
    assert.equal(
      carrierFinding(withSuitability, 'suitability-marker')?.result,
      'fail',
    );
    assert.equal(
      carrierFinding(carrierBody(), 'suitability-marker')?.result,
      'pass',
    );

    const withBlockedBy = carrierBody({
      intro: 'Holds drafts.\n\n<!-- idd-skill-blocked-by: example -->',
    });
    assert.equal(
      carrierFinding(withBlockedBy, 'dependency-marker-rule')?.result,
      'fail',
    );
  },
);

carrierTest(
  'carrier-label requires the configured authoring-only label when labels are supplied (#4250)',
  () => {
    const body = carrierBody();
    assert.equal(
      carrierFinding(body, 'carrier-label', { labels: ['status:authoring'] })
        ?.result,
      'fail',
    );
    assert.equal(
      carrierFinding(body, 'carrier-label', {
        labels: ['status:authoring-only'],
      })?.result,
      'pass',
    );
    assert.equal(
      carrierFinding(body, 'carrier-label', { labels: [] })?.result,
      'pass',
    );
    assert.equal(
      carrierFinding(body, 'carrier-label', {
        labels: ['status:carrier'],
        authoringOnlyLabelName: 'status:carrier',
      })?.result,
      'pass',
    );
    assert.equal(
      carrierFinding(body, 'carrier-label', {
        labels: ['status:authoring-only'],
        authoringOnlyLabelName: 'status:carrier',
      })?.result,
      'fail',
    );
  },
);

carrierTest(
  'every triage finding reports not applicable for a draft carrier, even with no title (#4250)',
  () => {
    const body = carrierBody().replace(
      '# Draft carrier for the follow-ups\n\n',
      '',
    );
    const triage = carrierAudit(body).findings.filter((finding) =>
      finding.id.startsWith('triage-'),
    );
    assert.ok(triage.length > 0);
    for (const finding of triage) {
      assert.equal(finding.result, 'pass', finding.id);
      assert.match(
        finding.detail,
        /not applicable: a draft carrier/u,
        finding.id,
      );
    }
  },
);

carrierTest(
  'the compiled CLI rejects --shape carrier with --expect-bucket and an unknown shape (#4250)',
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'idd-audit-carrier-cli-'));
    try {
      const bodyPath = join(tempRoot, 'carrier.md');
      writeFileSync(bodyPath, carrierBody());
      assert.equal(
        runCliRaw([
          '--shape',
          'carrier',
          '--body-file',
          bodyPath,
          '--expect-bucket',
          'needs-decision',
        ]).status,
        2,
      );
      assert.equal(
        runCliRaw(['--shape', 'epic', '--body-file', bodyPath]).status,
        2,
      );
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

carrierTest(
  'the compiled CLI honors a configured labels.authoringOnlyLabelName for a CRLF carrier (#4250)',
  () => {
    const tempRoot = mkdtempSync(join(tmpdir(), 'idd-audit-carrier-label-'));
    try {
      const bodyPath = join(tempRoot, 'carrier.md');
      writeFileSync(
        bodyPath,
        carrierBody({ release: ['Blocked by #12'] }).replace(/\n/g, '\r\n'),
      );
      const configPath = join(tempRoot, 'config.json');
      writeFileSync(
        configPath,
        JSON.stringify({
          labels: { authoringOnlyLabelName: 'status:carrier-only' },
        }),
      );
      const labelFinding = (label: string) =>
        runCli([
          '--shape',
          'carrier',
          '--body-file',
          bodyPath,
          '--marker-prefix',
          'idd-skill',
          '--config',
          configPath,
          '--label',
          label,
        ]).findings.find((entry) => entry.id === 'carrier-label');

      assert.equal(labelFinding('status:carrier-only')?.result, 'pass');
      assert.equal(labelFinding('status:authoring-only')?.result, 'fail');
      const drafts = runCli([
        '--shape',
        'carrier',
        '--body-file',
        bodyPath,
        '--marker-prefix',
        'idd-skill',
        '--config',
        configPath,
      ]).findings.find((entry) => entry.id === 'carrier-drafts');
      assert.equal(drafts?.result, 'pass');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  },
);

test('dependency inventory reuses shared syntax parsers without changing audit results (#4648)', () => {
  const body = roadmapBody()
    .replaceAll('idd-skill-', 'team-')
    .replace(
      'Why this exists.',
      [
        'Why this exists.',
        '',
        'Blocked by #42, other/repo#80, #0, and #43',
        'Blocked by #42',
        '> Depends on https://github.com/kurone-kito/idd-skill/issues/41, kurone-kito/idd-skill#44, #42',
        'Depends on https://github.com/other/repo/issues/81',
        'Refs #501 (non-blocking)',
        'Ref #502',
        '`Blocked by #90`',
        '<!-- Depends on #91 -->',
        '```md',
        'Depends on #92',
        '```',
        'This sentence mentions Blocked by #99 without declaring a prerequisite.',
        'See this before #98; it is not encoded as a hard edge.',
      ].join('\n'),
    )
    .replace(
      '- [ ] #100',
      [
        '- [ ] #100',
        '- [x] [#101](https://github.com/kurone-kito/idd-skill/issues/101)',
        '- [ ] [upstream issue](https://github.com/other/repo/issues/777)',
        '- [ ] [another upstream issue](https://github.com/different/repo/issues/777)',
        '- [ ] #100',
      ].join('\n'),
    )
    .replace(
      '## Success criteria',
      [
        '<!-- team-blocked-by: phase-b -->',
        '<!-- team-blocked-by: phase-a -->',
        '<!-- team-blocked-by: phase-a -->',
        '`<!-- team-blocked-by: hidden-inline -->`',
        '```html',
        '<!-- team-blocked-by: hidden-fenced -->',
        '```',
        '',
        '## Success criteria',
      ].join('\n'),
    )
    .replace(/\n/gu, '\r\n');
  const options = {
    shape: 'roadmap' as const,
    markerPrefix: 'team',
    currentRepo: 'kurone-kito/idd-skill',
  };
  const withoutInventory = auditAuthoredIssue(body, options);
  const withInventory = auditAuthoredIssue(body, {
    ...options,
    dependencyInventory: true,
  });

  assert.deepEqual(Object.keys(withoutInventory), [
    'shape',
    'markerPrefix',
    'passed',
    'findings',
  ]);
  assert.equal(withInventory.passed, withoutInventory.passed);
  assert.deepEqual(withInventory.findings, withoutInventory.findings);
  assert.equal(
    withInventory.findings.find(
      (finding) => finding.id === 'dependency-line-grammar',
    )?.result,
    'fail',
    'malformed and mid-line near-misses remain visible in the existing finding',
  );

  const inventory = withInventory.dependencyInventory;
  assert.ok(inventory);
  assert.match(inventory.scope, /syntax inventory/iu);
  assert.match(inventory.scope, /not a live graph/u);
  assert.match(inventory.scope, /edge-necessity proof/u);
  assert.match(inventory.scope, /independence verdict/u);
  assert.match(inventory.scope, /exhaustive history/u);
  assert.match(
    inventory.scope,
    /no recognized local hard-prerequisite syntax/u,
  );
  assert.match(inventory.scope, /unresolvedQualifiedReferences/u);
  assert.deepEqual(inventory.hardIssuePrerequisites, [41, 42, 43, 44]);
  assert.deepEqual(inventory.unresolvedQualifiedReferences, [
    {
      token: 'https://github.com/other/repo/issues/81',
      reason: 'cross_repository_reference',
    },
    {
      token: 'other/repo#80',
      reason: 'cross_repository_reference',
    },
  ]);
  assert.deepEqual(inventory.sequentialRoadmapBlockers, ['phase-a', 'phase-b']);
  assert.deepEqual(
    inventory.tracksMembership.map(({ target, relationship }) => ({
      target,
      relationship,
    })),
    [
      { target: 100, relationship: 'task-list' },
      { target: 101, relationship: 'task-list' },
      { target: 777, relationship: 'unresolvable-reference' },
      { target: 777, relationship: 'unresolvable-reference' },
    ],
  );
  assert.deepEqual(
    inventory.tracksMembership
      .filter(({ relationship }) => relationship === 'unresolvable-reference')
      .map(({ target, evidence }) => ({ target, evidence })),
    [
      {
        target: 777,
        evidence:
          '- [ ] [another upstream issue](https://github.com/different/repo/issues/777)',
      },
      {
        target: 777,
        evidence:
          '- [ ] [upstream issue](https://github.com/other/repo/issues/777)',
      },
    ],
  );
  assert.deepEqual(
    inventory.ordinaryReferences.map(({ target, relationship }) => ({
      target,
      relationship,
    })),
    [
      { target: 501, relationship: 'non-blocking-reference' },
      { target: 502, relationship: 'reference' },
    ],
  );
  assert.ok(!inventory.hardIssuePrerequisites.includes(100));
  assert.ok(!inventory.hardIssuePrerequisites.includes(501));
});

test('dependency inventory does not infer whether a well-formed edge is necessary (#4648)', () => {
  const necessary = auditAuthoredIssue(
    childBody({
      extraMarkers: 'Blocked by #44\n\nImplementation needs #44 first.',
    }),
    { shape: 'child', dependencyInventory: true },
  ).dependencyInventory;
  const unnecessary = auditAuthoredIssue(
    childBody({
      extraMarkers: 'Blocked by #44\n\nThis edge is intentionally redundant.',
    }),
    { shape: 'child', dependencyInventory: true },
  ).dependencyInventory;

  assert.ok(necessary);
  assert.ok(unnecessary);
  assert.deepEqual(necessary, unnecessary);
  assert.deepEqual(necessary.hardIssuePrerequisites, [44]);
});

test('dependency inventory is opt-in across direct and bin CLIs without affecting pass or exit status (#4648)', () => {
  const tempRoot = mkdtempSync(join(tmpdir(), 'idd-dependency-inventory-cli-'));
  try {
    const bodyPath = join(tempRoot, 'draft.md');
    const baseArgs = [
      '--shape',
      'roadmap',
      '--body-file',
      bodyPath,
      '--marker-prefix',
      'idd-skill',
      '--current-repo',
      'kurone-kito/idd-skill',
    ];
    const fixtures = [
      {
        name: 'well-formed dependency',
        markerPrefix: 'idd-skill',
        body: roadmapBody().replace(
          'Why this exists.',
          'Why this exists.\n\nBlocked by #201\n\nOnce #201 is available, work can start.',
        ),
        expectedStatus: 0,
      },
      {
        name: 'malformed mid-line dependency',
        markerPrefix: 'idd-skill',
        body: roadmapBody().replace(
          'Why this exists.',
          'Why this exists.\n\nNarrative text Depends on #201.',
        ),
        expectedStatus: 1,
      },
      {
        name: 'mixed dependencies, masking, CRLF, and roadmap references',
        markerPrefix: 'team',
        body: roadmapBody()
          .replaceAll('idd-skill-', 'team-')
          .replace(
            'Why this exists.',
            [
              'Why this exists.',
              '',
              'Blocked by #42, other/repo#80, #0, and #43',
              'Blocked by #42',
              '> Depends on https://github.com/kurone-kito/idd-skill/issues/41, kurone-kito/idd-skill#44, #42',
              'Depends on https://github.com/other/repo/issues/81',
              'Refs #501 (non-blocking)',
              'Ref #502',
              '`Blocked by #90`',
              '<!-- Depends on #91 -->',
              '```md',
              'Depends on #92',
              '```',
              'This sentence mentions Blocked by #99 without declaring a prerequisite.',
              'See this before #98; it is not encoded as a hard edge.',
            ].join('\n'),
          )
          .replace(
            '- [ ] #100',
            [
              '- [ ] #100',
              '- [x] [#101](https://github.com/kurone-kito/idd-skill/issues/101)',
              '- [ ] [upstream issue](https://github.com/other/repo/issues/777)',
              '- [ ] [another upstream issue](https://github.com/different/repo/issues/777)',
              '- [ ] #100',
            ].join('\n'),
          )
          .replace(
            '## Success criteria',
            [
              '<!-- team-blocked-by: phase-b -->',
              '<!-- team-blocked-by: phase-a -->',
              '<!-- team-blocked-by: phase-a -->',
              '`<!-- team-blocked-by: hidden-inline -->`',
              '```html',
              '<!-- team-blocked-by: hidden-fenced -->',
              '```',
              '',
              '## Success criteria',
            ].join('\n'),
          )
          .replace(/\n/gu, '\r\n'),
        expectedStatus: 1,
        expectedInventory: {
          hardIssuePrerequisites: [41, 42, 43, 44],
          unresolvedQualifiedReferences: [
            'https://github.com/other/repo/issues/81',
            'other/repo#80',
          ],
          sequentialRoadmapBlockers: ['phase-a', 'phase-b'],
          tracksMembership: [100, 101, 777, 777],
          ordinaryReferences: [501, 502],
        },
      },
    ];

    for (const fixture of fixtures) {
      writeFileSync(bodyPath, fixture.body);
      for (const cliPath of [CLI_PATH, BIN_PATH]) {
        const fixtureArgs = [
          ...baseArgs.slice(0, baseArgs.indexOf('--marker-prefix') + 1),
          fixture.markerPrefix,
          ...baseArgs.slice(baseArgs.indexOf('--marker-prefix') + 2),
        ];
        const withoutFlag = runCliRaw(fixtureArgs, cliPath);
        const withFlag = runCliRaw(
          [...fixtureArgs, '--dependency-inventory'],
          cliPath,
        );
        assert.equal(withoutFlag.status, fixture.expectedStatus, fixture.name);
        assert.equal(withFlag.status, fixture.expectedStatus, fixture.name);
        const defaultReport = JSON.parse(withoutFlag.stdout) as {
          passed: boolean;
          findings: unknown[];
          dependencyInventory?: unknown;
        };
        const inventoryReport = JSON.parse(withFlag.stdout) as {
          passed: boolean;
          findings: unknown[];
          dependencyInventory?: {
            hardIssuePrerequisites: number[];
            unresolvedQualifiedReferences: { token: string }[];
            sequentialRoadmapBlockers: string[];
            tracksMembership: { target: number }[];
            ordinaryReferences: { target: number }[];
            scope: string;
          };
        };
        assert.deepEqual(Object.keys(defaultReport), [
          'shape',
          'markerPrefix',
          'passed',
          'findings',
        ]);
        assert.equal(inventoryReport.passed, defaultReport.passed);
        assert.deepEqual(inventoryReport.findings, defaultReport.findings);
        assert.ok(inventoryReport.dependencyInventory);
        assert.match(
          inventoryReport.dependencyInventory.scope,
          /syntax inventory/iu,
        );
        assert.deepEqual(
          inventoryReport.dependencyInventory.hardIssuePrerequisites,
          fixture.expectedInventory !== undefined
            ? fixture.expectedInventory.hardIssuePrerequisites
            : fixture.expectedStatus === 0
              ? [201]
              : [],
        );
        if (fixture.expectedInventory !== undefined) {
          assert.deepEqual(
            {
              hardIssuePrerequisites:
                inventoryReport.dependencyInventory.hardIssuePrerequisites,
              unresolvedQualifiedReferences:
                inventoryReport.dependencyInventory.unresolvedQualifiedReferences.map(
                  ({ token }) => token,
                ),
              sequentialRoadmapBlockers:
                inventoryReport.dependencyInventory.sequentialRoadmapBlockers,
              tracksMembership:
                inventoryReport.dependencyInventory.tracksMembership.map(
                  ({ target }) => target,
                ),
              ordinaryReferences:
                inventoryReport.dependencyInventory.ordinaryReferences.map(
                  ({ target }) => target,
                ),
            },
            fixture.expectedInventory,
          );
        }

        const defaultTable = runCliRaw(
          [...fixtureArgs, '--format', 'table'],
          cliPath,
        );
        const inventoryTable = runCliRaw(
          [...fixtureArgs, '--format', 'table', '--dependency-inventory'],
          cliPath,
        );
        assert.equal(defaultTable.status, fixture.expectedStatus, fixture.name);
        assert.equal(
          inventoryTable.status,
          fixture.expectedStatus,
          fixture.name,
        );
        assert.ok(!defaultTable.stdout.includes('dependency inventory:'));
        assert.ok(
          inventoryTable.stdout.includes('dependency inventory: syntax only'),
        );
        assert.ok(inventoryTable.stdout.includes('hard-issue-prerequisite'));
        if (fixture.expectedStatus === 0) {
          assert.ok(inventoryTable.stdout.includes('#201'));
        }
        if (fixture.expectedInventory !== undefined) {
          for (const identity of [
            'https://github.com/other/repo/issues/81',
            'other/repo#80',
            'phase-a',
            'phase-b',
            '#777',
            '#501',
            '#502',
          ]) {
            assert.ok(
              inventoryTable.stdout.includes(identity),
              `inventory table is missing ${identity}`,
            );
          }
        }
      }
    }
  } finally {
    rmSync(tempRoot, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------
// Auto-decide confirmation shape (#4961)
// ---------------------------------------------------------------------

const CONFIRMATION_PUBLICATION =
  '<!-- idd-skill-authoring-publication: target=target-1; anchor=kurone-kito/idd-skill#4955; set=set-abc; session=session-1; token=token-1 -->';
const CONFIRMATION_RECORD =
  '<!-- idd-skill-auto-decision: class=runtimeQuestion; source=kurone-kito/idd-skill#4972; claim=claim-1; set=none; decision=dec-1 -->';
const CONFIRMATION_SECTIONS = [
  '## Stop',
  '',
  'The run paused on a question.',
  '',
  '## Options',
  '',
  "### Keep today's behavior",
  '',
  'Cost: the run waits for a person.',
  '',
  '### Proceed with the change',
  '',
  'Cost: a small risk of rework.',
  '',
  '## Chosen option',
  '',
  'Proceed with the change',
  '',
  '## How to undo',
  '',
  'Revert the commit.',
  '',
  '## Question',
  '',
  'Question: Closing this issue confirms the choice; a comment naming another option asks for rework.',
];

function confirmationBody(
  record: string = CONFIRMATION_RECORD,
  extra: string[] = [],
): string {
  return [
    CONFIRMATION_PUBLICATION,
    record,
    '',
    ...CONFIRMATION_SECTIONS,
    ...extra,
  ].join('\n');
}

function confirmationAudit(
  body: string,
  overrides: Partial<Parameters<typeof auditAuthoredIssue>[1]> = {},
) {
  return auditAuthoredIssue(body, {
    shape: 'confirmation',
    markerPrefix: 'idd-skill',
    currentRepo: 'kurone-kito/idd-skill',
    ...overrides,
  });
}

function failingIds(report: ReturnType<typeof auditAuthoredIssue>): string[] {
  return report.findings.filter((f) => f.result === 'fail').map((f) => f.id);
}

test('a well-formed confirmation body passes (#4961)', () => {
  const report = confirmationAudit(confirmationBody());
  assert.equal(report.passed, true, JSON.stringify(failingIds(report)));
});

test('a missing record marker fails the record position check (#4961)', () => {
  const body = [CONFIRMATION_PUBLICATION, '', ...CONFIRMATION_SECTIONS].join(
    '\n',
  );
  assert.ok(
    failingIds(confirmationAudit(body)).includes('confirmation-record-marker'),
  );
});

test('a record marker that is not the first non-blank line after the publication line fails (#4961)', () => {
  const body = [
    CONFIRMATION_PUBLICATION,
    `  ${CONFIRMATION_RECORD}`,
    '',
    ...CONFIRMATION_SECTIONS,
  ].join('\n');
  assert.ok(
    failingIds(confirmationAudit(body)).includes('confirmation-record-marker'),
  );
});

test('a second auto-decision marker anywhere in the body fails, code included (#4961)', () => {
  const body = confirmationBody(CONFIRMATION_RECORD, [
    '',
    '`<!-- idd-skill-auto-decision-void: decision=dec-2 -->`',
  ]);
  assert.ok(
    failingIds(confirmationAudit(body)).includes('confirmation-single-marker'),
  );
});

test('a decisionIssue class or an unknown class fails the record marker (#4961)', () => {
  for (const cls of ['decisionIssue', 'somethingElse']) {
    const record = CONFIRMATION_RECORD.replace(
      'class=runtimeQuestion',
      `class=${cls}`,
    );
    assert.ok(
      failingIds(confirmationAudit(confirmationBody(record))).includes(
        'confirmation-record-marker',
      ),
      cls,
    );
  }
});

test('a wrong claim and set pairing fails the pairing check (#4961)', () => {
  const runtimeWithSet = CONFIRMATION_RECORD.replace('set=none', 'set=set-1');
  assert.ok(
    failingIds(confirmationAudit(confirmationBody(runtimeWithSet))).includes(
      'confirmation-pairing',
    ),
  );
  const b1WithClaim = CONFIRMATION_RECORD.replace(
    'class=runtimeQuestion',
    'class=b1Leftover',
  );
  assert.ok(
    failingIds(confirmationAudit(confirmationBody(b1WithClaim))).includes(
      'confirmation-pairing',
    ),
  );
  const authoringSameSet =
    '<!-- idd-skill-auto-decision: class=authoringChoice; source=kurone-kito/idd-skill#4972; claim=none; set=set-abc; decision=dec-3 -->';
  assert.ok(
    failingIds(confirmationAudit(confirmationBody(authoringSameSet))).includes(
      'confirmation-pairing',
    ),
  );
});

test('a source in another repository fails the source check (#4961)', () => {
  const record = CONFIRMATION_RECORD.replace(
    'kurone-kito/idd-skill#4972',
    'someone/else#4972',
  );
  assert.ok(
    failingIds(confirmationAudit(confirmationBody(record))).includes(
      'confirmation-source',
    ),
  );
});

test('a missing or repeated heading fails the headings check (#4961)', () => {
  const missing = confirmationBody().replace('## How to undo\n', '');
  assert.ok(
    failingIds(confirmationAudit(missing)).includes('confirmation-headings'),
  );
  const repeated = confirmationBody(CONFIRMATION_RECORD, [
    '',
    '## Stop',
    '',
    'again',
  ]);
  assert.ok(
    failingIds(confirmationAudit(repeated)).includes('confirmation-headings'),
  );
});

test('a worktreeRemnant stop needs one Subject: line; a runtimeQuestion stop does not (#4961)', () => {
  const remnant = CONFIRMATION_RECORD.replace(
    'class=runtimeQuestion',
    'class=worktreeRemnant',
  ).replace('claim=claim-1', 'claim=claim-9');
  const withoutSubject = confirmationAudit(confirmationBody(remnant));
  assert.ok(failingIds(withoutSubject).includes('confirmation-subject'));
  const withSubject = confirmationBody(remnant).replace(
    'The run paused on a question.',
    'Subject: `/tmp/worktree-a`\n\nThe run paused on a question.',
  );
  assert.equal(
    confirmationAudit(withSubject).passed,
    true,
    JSON.stringify(failingIds(confirmationAudit(withSubject))),
  );
});

test('a worktreeRemnant subject hidden in an HTML comment fails (#5022)', () => {
  const remnant = CONFIRMATION_RECORD.replace(
    'class=runtimeQuestion',
    'class=worktreeRemnant',
  ).replace('claim=claim-1', 'claim=claim-9');
  const body = confirmationBody(remnant).replace(
    'The run paused on a question.',
    '<!--\nSubject: `/tmp/worktree-a`\n-->\n\nThe run paused on a question.',
  );

  assert.ok(
    failingIds(confirmationAudit(body)).includes('confirmation-subject'),
  );
});

test('the options and the chosen option follow the contract (#4961)', () => {
  const single = confirmationBody().replace(
    '### Proceed with the change\n\nCost: a small risk of rework.\n',
    '',
  );
  assert.ok(
    failingIds(confirmationAudit(single)).includes('confirmation-options'),
  );
  const noCost = confirmationBody().replace(
    'Cost: a small risk of rework.',
    'No cost line here.',
  );
  assert.ok(
    failingIds(confirmationAudit(noCost)).includes('confirmation-costs'),
  );
  const keepChosen = confirmationBody().replace(
    'Proceed with the change\n\n## How',
    "Keep today's behavior\n\n## How",
  );
  assert.ok(
    failingIds(confirmationAudit(keepChosen)).includes(
      'confirmation-chosen-option',
    ),
  );
});

test('chosen option comparison preserves inline-code title text (#5022)', () => {
  const matching = confirmationBody()
    .replace('### Proceed with the change', '### Proceed with `safe` mode')
    .replace(
      '## Chosen option\n\nProceed with the change',
      '## Chosen option\n\nProceed with `safe` mode',
    );
  assert.equal(
    confirmationAudit(matching).passed,
    true,
    JSON.stringify(failingIds(confirmationAudit(matching))),
  );

  const mismatch = matching.replace(
    '## Chosen option\n\nProceed with `safe` mode',
    '## Chosen option\n\nProceed with `unsafe` mode',
  );
  assert.ok(
    failingIds(confirmationAudit(mismatch)).includes(
      'confirmation-chosen-option',
    ),
  );
});

test('a fenced example inside Options does not add an option (#5022)', () => {
  const body = confirmationBody()
    .replace(
      '### Proceed with the change\n\nCost: a small risk of rework.\n\n',
      '',
    )
    .replace(
      '## Options\n\n',
      '## Options\n\n```markdown\n### Example only\n\nCost: ignored\n```\n\n',
    );
  assert.ok(
    failingIds(confirmationAudit(body)).includes('confirmation-options'),
  );
});

test('required confirmation sections inside an HTML comment are hidden (#5022)', () => {
  const body = `${confirmationBody().replace('## Stop\n', '<!--\n## Stop\n')}\n-->`;
  const report = confirmationAudit(body);
  assert.ok(failingIds(report).includes('confirmation-headings'));
  assert.equal(
    report.findings.find(
      (finding) => finding.id === 'confirmation-record-marker',
    )?.result,
    'pass',
  );
});

test('forbidden marker checks still read raw HTML-comment text (#5022)', () => {
  const report = confirmationAudit(
    confirmationBody(CONFIRMATION_RECORD, ['', '<!-- idd-skill-effort: S -->']),
  );
  assert.ok(failingIds(report).includes('confirmation-forbidden-markers'));
});

test('a question needs exactly one Question: line (#4961)', () => {
  const none = confirmationBody().replace('Question: Closing', 'Closing');
  assert.ok(
    failingIds(confirmationAudit(none)).includes('confirmation-question'),
  );
});

test('a forbidden marker or footer fails the forbidden check (#4961)', () => {
  const body = confirmationBody(CONFIRMATION_RECORD, [
    '',
    '<!-- idd-skill-effort: S -->',
  ]);
  assert.ok(
    failingIds(confirmationAudit(body)).includes(
      'confirmation-forbidden-markers',
    ),
  );
});

test('labels must include the confirmation label, and it must not collide (#4961)', () => {
  assert.ok(
    failingIds(
      confirmationAudit(confirmationBody(), { labels: ['enhancement'] }),
    ).includes('confirmation-label'),
  );
  assert.equal(
    confirmationAudit(confirmationBody(), {
      labels: ['status:needs-confirmation'],
    }).passed,
    true,
  );
  assert.ok(
    failingIds(
      confirmationAudit(confirmationBody(), {
        confirmationLabelName: 'status:authoring',
        authoringLabelName: 'status:authoring',
      }),
    ).includes('confirmation-label-collision'),
  );
  assert.ok(
    failingIds(
      confirmationAudit(confirmationBody(), {
        unreadableConfigPath: '.github/idd/config.json',
      }),
    ).includes('confirmation-policy'),
  );
});

test('record mode checks the first line and the expected fields (#4961)', () => {
  const record = [CONFIRMATION_RECORD, '', ...CONFIRMATION_SECTIONS].join('\n');
  const expected = {
    confirmationRecord: true,
    expectClass: 'runtimeQuestion',
    expectSource: 'kurone-kito/idd-skill#4972',
    expectClaim: 'claim-1',
    expectSet: 'none',
  };
  assert.equal(
    confirmationAudit(record, expected).passed,
    true,
    JSON.stringify(failingIds(confirmationAudit(record, expected))),
  );
  assert.ok(
    failingIds(
      confirmationAudit(record, {
        ...expected,
        expectClass: 'authoringChoice',
      }),
    ).includes('confirmation-record-class'),
  );
  const notFirst = ['', record].join('\n');
  assert.ok(
    failingIds(confirmationAudit(notFirst, expected)).includes(
      'confirmation-record-marker',
    ),
  );
});

test('the marker parsers accept the four well-formed markers and reject malformed ones (#4961)', () => {
  const prefix = 'idd-skill';
  assert.deepEqual(parseAutoDecisionRecordMarker(CONFIRMATION_RECORD, prefix), {
    class: 'runtimeQuestion',
    source: 'kurone-kito/idd-skill#4972',
    claim: 'claim-1',
    set: 'none',
    decision: 'dec-1',
  });
  assert.equal(
    parseAutoDecisionRecordMarker(
      CONFIRMATION_RECORD.replace(
        'claim=claim-1; set=none',
        'set=none; claim=claim-1',
      ),
      prefix,
    ),
    null,
  );
  assert.equal(
    parseAutoDecisionRecordMarker(
      CONFIRMATION_RECORD.replace('decision=dec-1', 'decision=dec 1'),
      prefix,
    ),
    null,
  );
  assert.equal(
    parseAutoDecisionRecordMarker(`${CONFIRMATION_RECORD} extra`, prefix),
    null,
  );
  const link =
    '<!-- idd-skill-auto-decision-link: class=runtimeQuestion; claim=claim-1; set=none; decision=dec-1; confirmation=kurone-kito/idd-skill#4973 -->';
  assert.deepEqual(
    parseAutoDecisionLinkMarker(link, prefix)?.confirmation,
    'kurone-kito/idd-skill#4973',
  );
  assert.equal(
    parseAutoDecisionLinkMarker(
      link.replace(
        'confirmation=kurone-kito/idd-skill#4973',
        'confirmation=bad',
      ),
      prefix,
    ),
    null,
  );
  assert.equal(
    parseAutoDecisionVoidMarker(
      '<!-- idd-skill-auto-decision-void: decision=dec-1 -->',
      prefix,
    ),
    'dec-1',
  );
  assert.equal(
    parseAutoDecisionVoidMarker(
      '<!-- idd-skill-auto-decision-void: decision=dec-1; kind=x -->',
      prefix,
    ),
    null,
  );
  assert.deepEqual(
    parseAutoDecisionNoteMarker(
      '<!-- idd-skill-auto-decision-note: decision=dec-1; kind=location -->',
      prefix,
    ),
    { decision: 'dec-1', kind: 'location' },
  );
  assert.equal(
    parseAutoDecisionNoteMarker(
      '<!-- idd-skill-auto-decision-note: decision=dec-1; kind=other -->',
      prefix,
    ),
    null,
  );
  assert.equal(parseConfirmationSubjectLine('Subject: `/a/b`'), '/a/b');
  assert.equal(
    parseConfirmationSubjectLine('Subject: `two` and `spans`'),
    null,
  );
  assert.equal(parseConfirmationSubjectLine('Subject: ` padded `'), null);
});

test('the confirmation shape needs --current-repo on the command line (#4961)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'confirmation-cli-'));
  try {
    const bodyPath = join(dir, 'body.md');
    writeFileSync(bodyPath, confirmationBody());
    const result = spawnSync(
      process.execPath,
      [CLI_PATH, '--shape', 'confirmation', '--body-file', bodyPath],
      { encoding: 'utf8' },
    );
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /--current-repo/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('record mode compares the record subject with the expected subject (#4961)', () => {
  const remnant = CONFIRMATION_RECORD.replace(
    'class=runtimeQuestion',
    'class=worktreeRemnant',
  ).replace('claim=claim-1', 'claim=claim-9');
  const record = [
    remnant,
    '',
    '## Stop',
    '',
    'Subject: `/wrong/worktree`',
    '',
    ...CONFIRMATION_SECTIONS.slice(2),
  ].join('\n');
  const expected = {
    confirmationRecord: true,
    expectClass: 'worktreeRemnant',
    expectSource: 'kurone-kito/idd-skill#4972',
    expectClaim: 'claim-9',
    expectSet: 'none',
  };
  assert.ok(
    failingIds(
      confirmationAudit(record, {
        ...expected,
        expectSubject: '/expected/worktree',
      }),
    ).includes('confirmation-record-subject'),
  );
  assert.equal(
    confirmationAudit(record, { ...expected, expectSubject: '/wrong/worktree' })
      .passed,
    true,
  );
});

test('record mode rejects an expected subject hidden in an HTML comment (#5022)', () => {
  const remnant = CONFIRMATION_RECORD.replace(
    'class=runtimeQuestion',
    'class=worktreeRemnant',
  ).replace('claim=claim-1', 'claim=claim-9');
  const record = [
    remnant,
    '',
    '## Stop',
    '',
    '<!--',
    'Subject: `/expected/worktree`',
    '-->',
    '',
    ...CONFIRMATION_SECTIONS.slice(2),
  ].join('\n');

  assert.ok(
    failingIds(
      confirmationAudit(record, {
        confirmationRecord: true,
        expectClass: 'worktreeRemnant',
        expectSource: 'kurone-kito/idd-skill#4972',
        expectClaim: 'claim-9',
        expectSet: 'none',
        expectSubject: '/expected/worktree',
      }),
    ).includes('confirmation-record-subject'),
  );
});

test('record mode rejects a publication line anywhere in the record comment (#4961)', () => {
  const record = [
    CONFIRMATION_RECORD,
    '',
    ...CONFIRMATION_SECTIONS,
    '',
    CONFIRMATION_PUBLICATION,
  ].join('\n');
  const expected = {
    confirmationRecord: true,
    expectClass: 'runtimeQuestion',
    expectSource: 'kurone-kito/idd-skill#4972',
    expectClaim: 'claim-1',
    expectSet: 'none',
  };
  assert.ok(
    failingIds(confirmationAudit(record, expected)).includes(
      'confirmation-record-publication',
    ),
  );
});

test('a confirmation label that collides with roadmapLabelName or readyLabelName fails (#4961)', () => {
  const policy = { labels: { roadmapLabelName: 'status:needs-confirmation' } };
  assert.ok(
    failingIds(
      confirmationAudit(confirmationBody(), { policyConfig: policy }),
    ).includes('confirmation-label-collision'),
  );
  const ready = {
    approvalSignals: { readyLabelName: 'Status:Needs-Confirmation ' },
  };
  assert.ok(
    failingIds(
      confirmationAudit(confirmationBody(), { policyConfig: ready }),
    ).includes('confirmation-label-collision'),
  );
});

test('an unreadable default policy file fails the policy check through the CLI (#4961)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'confirmation-policy-'));
  try {
    mkdirSync(join(dir, '.github', 'idd'), { recursive: true });
    writeFileSync(join(dir, '.github', 'idd', 'config.json'), '{ not json');
    const bodyPath = join(dir, 'body.md');
    writeFileSync(bodyPath, confirmationBody());
    const result = spawnSync(
      process.execPath,
      [
        CLI_PATH,
        '--shape',
        'confirmation',
        '--current-repo',
        'kurone-kito/idd-skill',
        '--body-file',
        bodyPath,
      ],
      { encoding: 'utf8', cwd: dir },
    );
    assert.notEqual(result.status, 0);
    assert.match(
      result.stdout + result.stderr,
      /confirmation-policy|unreadable/,
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a new confirmation body must open with a well-formed publication marker (#4961)', () => {
  const misplaced = [
    confirmationBody().replace(`${CONFIRMATION_PUBLICATION}\n`, ''),
  ]
    .map((text) => `Intro line\n${text}`)
    .join('');
  assert.ok(
    failingIds(confirmationAudit(misplaced, { newIssue: true })).includes(
      'confirmation-publication',
    ),
  );
  assert.equal(
    confirmationAudit(confirmationBody(), { newIssue: true }).findings.find(
      (f) => f.id === 'confirmation-publication',
    )?.result,
    'pass',
  );
});

test('an opaque marker value may hold a colon, which the contract allows (#5021)', () => {
  const record =
    '<!-- idd-skill-auto-decision: class=runtimeQuestion; source=kurone-kito/idd-skill#4972; claim=claim:1; set=none; decision=dec:1 -->';
  const report = confirmationAudit(confirmationBody(record));
  assert.equal(report.passed, true, JSON.stringify(failingIds(report)));
});

test('an opaque marker value with a semicolon still fails the record check (#5021)', () => {
  const record =
    '<!-- idd-skill-auto-decision: class=runtimeQuestion; source=kurone-kito/idd-skill#4972; claim=claim-1; set=none; decision=dec;1 -->';
  assert.ok(
    failingIds(confirmationAudit(confirmationBody(record))).includes(
      'confirmation-record-marker',
    ),
  );
});

test('a confirmation audit reports the triage findings as not applicable (#5021)', () => {
  const report = confirmationAudit(confirmationBody());
  const triage = report.findings.filter((f) => f.id.startsWith('triage-'));
  assert.ok(triage.length > 0, 'expected triage findings in the report');
  for (const finding of triage) {
    assert.equal(finding.result, 'pass', finding.id);
    assert.match(finding.detail, /not applicable/, finding.id);
  }
});

test('the confirmation label matches case-insensitively and ignores padding (#5021)', () => {
  const report = confirmationAudit(confirmationBody(), {
    labels: ['  Status:Needs-Confirmation '],
  });
  const label = report.findings.find((f) => f.id === 'confirmation-label');
  assert.equal(
    label?.result,
    'pass',
    label?.detail ?? 'no confirmation-label finding',
  );
});

test('an opaque marker value may contain `<!--`, which the contract does not forbid (#5021)', () => {
  const record =
    '<!-- idd-skill-auto-decision: class=runtimeQuestion; source=kurone-kito/idd-skill#4972; claim=claim-1; set=none; decision=dec<!--1 -->';
  assert.ok(
    !failingIds(confirmationAudit(confirmationBody(record))).includes(
      'confirmation-record-marker',
    ),
  );
});

test('the 128-character value limit counts Unicode characters, not UTF-16 units (#5021)', () => {
  const at = (n: number) =>
    `<!-- idd-skill-auto-decision: class=runtimeQuestion; source=kurone-kito/idd-skill#4972; claim=claim-1; set=none; decision=${'😀'.repeat(n)} -->`;
  assert.ok(
    !failingIds(confirmationAudit(confirmationBody(at(128)))).includes(
      'confirmation-record-marker',
    ),
  );
  assert.ok(
    failingIds(confirmationAudit(confirmationBody(at(129)))).includes(
      'confirmation-record-marker',
    ),
  );
});
