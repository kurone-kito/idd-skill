import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import { classifyLiveConfigSchemaFinding } from '../src/scripts/idd-doctor.mts';
import {
  AUTHORING_JOURNAL_REFERENCE_PATTERN,
  AUTO_DECIDE_CLASSES,
  clone,
  DEFAULT_PROVIDER,
  decideUrgencyDefer,
  findAutoDecideLabelCollisions,
  formatTriageLine,
  inspectAutoDecide,
  inspectCritiqueLoopDelegateLayer,
  inspectCritiqueLoopTelemetryHookLayer,
  inspectDevelopmentBranch,
  inspectIssueAuthoringDelegateLayer,
  inspectProvider,
  inspectStandingApprovals,
  normalizePolicyConfig,
  POLICY_DEFAULTS,
  parseIsoDurationToMs,
  parseTriageLine,
  relaxStepClauseParts,
  relaxStepForReviewCount,
  resolveDurableRecordTargets,
  resolveEffectiveCritiqueLoopDelegate,
  resolveEffectiveCritiqueLoopTelemetryHook,
  resolveEffectiveDevelopmentBranch,
  resolveEffectiveIssueAuthoringDelegate,
  resolveEffectiveProvider,
  resolveInstructionsSource,
  resolveIssueAuthoringAdversarialWaitCeiling,
  resolveMergePolicy,
  selectDesyncedIndex,
  type TriageRecord,
} from '../src/scripts/policy-helpers.mts';
import { loadJson, validate } from '../src/scripts/validate-schemas.mts';

test('issueScope defaults to roadmap-first and accepts all values', () => {
  assert.equal(POLICY_DEFAULTS.issueScope, 'roadmap-first');
  assert.equal(normalizePolicyConfig({}).issueScope, 'roadmap-first');
  assert.equal(
    normalizePolicyConfig({ issueScope: 'roadmap' }).issueScope,
    'roadmap',
  );
  assert.equal(
    normalizePolicyConfig({ issueScope: 'roadmap-first' }).issueScope,
    'roadmap-first',
  );
  assert.equal(
    normalizePolicyConfig({ issueScope: 'orphan-first' }).issueScope,
    'orphan-first',
  );
  assert.equal(
    normalizePolicyConfig({ issueScope: 'bogus' }).issueScope,
    'roadmap-first',
  );
});

test('instructionsSource defaults to distribution and only the exact repository-local value opts in', () => {
  assert.equal(POLICY_DEFAULTS.instructionsSource, 'distribution');
  assert.equal(normalizePolicyConfig({}).instructionsSource, 'distribution');
  assert.equal(
    normalizePolicyConfig({ instructionsSource: 'distribution' })
      .instructionsSource,
    'distribution',
  );
  assert.equal(
    normalizePolicyConfig({ instructionsSource: 'repository-local' })
      .instructionsSource,
    'repository-local',
  );
  for (const value of [
    'bogus',
    'Repository-Local',
    ' repository-local',
    'repository-local ',
    '',
    true,
    1,
    null,
    ['repository-local'],
    { value: 'repository-local' },
  ]) {
    assert.equal(
      normalizePolicyConfig({ instructionsSource: value }).instructionsSource,
      'distribution',
      `${JSON.stringify(value)} must resolve to distribution`,
    );
  }
});

test('instructionsSource leaves every other resolved setting unchanged', () => {
  const withoutSetting = (policy: object) =>
    Object.fromEntries(
      Object.entries(policy).filter(([key]) => key !== 'instructionsSource'),
    );
  const baseline = withoutSetting(normalizePolicyConfig(null));
  for (const value of ['distribution', 'repository-local', 'bogus', 7]) {
    assert.deepEqual(
      withoutSetting(normalizePolicyConfig({ instructionsSource: value })),
      baseline,
      `${JSON.stringify(value)}`,
    );
  }
});

test('resolveInstructionsSource returns repository-local only for the exact own string value', () => {
  assert.equal(resolveInstructionsSource({}), 'distribution');
  assert.equal(
    resolveInstructionsSource({ instructionsSource: 'distribution' }),
    'distribution',
  );
  assert.equal(
    resolveInstructionsSource({ instructionsSource: 'repository-local' }),
    'repository-local',
  );
  for (const value of [
    'bogus',
    'Repository-Local',
    ' repository-local',
    'repository-local ',
    '',
    true,
    1,
    null,
    undefined,
    ['repository-local'],
    { value: 'repository-local' },
    Object('repository-local'),
  ]) {
    assert.equal(
      resolveInstructionsSource({ instructionsSource: value }),
      'distribution',
      `${String(JSON.stringify(value))} must resolve to distribution`,
    );
  }
});

test('resolveInstructionsSource falls back to distribution for a document that is not a plain object', () => {
  for (const document of [
    null,
    undefined,
    ['repository-local'],
    [{ instructionsSource: 'repository-local' }],
    Object.assign(['x'], { instructionsSource: 'repository-local' }),
    'repository-local',
    7,
    true,
  ]) {
    assert.equal(
      resolveInstructionsSource(document),
      'distribution',
      `${String(JSON.stringify(document))} must resolve to distribution`,
    );
  }
});

test('resolveInstructionsSource rejects a class instance and any other non-plain object', () => {
  class Holder {
    instructionsSource = 'repository-local';
  }
  const date = Object.assign(new Date(0), {
    instructionsSource: 'repository-local',
  });
  const map = Object.assign(new Map(), {
    instructionsSource: 'repository-local',
  });
  const resetArray = Object.setPrototypeOf(
    Object.assign(['x'], { instructionsSource: 'repository-local' }),
    null,
  );
  for (const [label, document] of [
    ['class instance', new Holder()],
    ['Date', date],
    ['Map', map],
    ['array with a reset prototype', resetArray],
  ] as const) {
    assert.equal(resolveInstructionsSource(document), 'distribution', label);
  }
  assert.equal(
    resolveInstructionsSource(
      Object.assign(Object.create(Object.prototype), {
        instructionsSource: 'repository-local',
      }),
    ),
    'repository-local',
  );
});

test('resolveInstructionsSource reads own properties only', () => {
  // A plain-prototype object that answers every read still has no own property.
  const answersEveryRead = new Proxy(
    {},
    { get: () => 'repository-local' },
  ) as object;
  assert.equal(resolveInstructionsSource(answersEveryRead), 'distribution');
  const inherited = Object.create({ instructionsSource: 'repository-local' });
  assert.equal(resolveInstructionsSource(inherited), 'distribution');
  const bare = Object.create(null) as Record<string, unknown>;
  bare.instructionsSource = 'repository-local';
  assert.equal(resolveInstructionsSource(bare), 'repository-local');
  assert.equal(
    resolveInstructionsSource(
      JSON.parse('{"__proto__":{"instructionsSource":"repository-local"}}'),
    ),
    'distribution',
  );
});

test('resolveInstructionsSource agrees with normalizePolicyConfig on every JSON-reachable input', () => {
  for (const document of [
    {},
    { instructionsSource: 'distribution' },
    { instructionsSource: 'repository-local' },
    { instructionsSource: 'bogus' },
    { instructionsSource: 3 },
    { instructionsSource: null },
    { instructionsSource: {} },
    { instructionsSource: [] },
    null,
    [],
    Object.assign(['x'], { instructionsSource: 'repository-local' }),
    'text',
    0,
  ]) {
    assert.equal(
      resolveInstructionsSource(document),
      normalizePolicyConfig(document).instructionsSource,
      JSON.stringify(document),
    );
  }
});

test('the policy schema accepts both instructionsSource values and rejects anything else', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const base = loadJson('fixtures/schemas/policy.valid.json') as Record<
    string,
    unknown
  >;
  assert.deepEqual(validate(base, schema), []);
  for (const value of ['distribution', 'repository-local']) {
    const config = { ...base, instructionsSource: value };
    assert.deepEqual(validate(config, schema), [], value);
    assert.equal(classifyLiveConfigSchemaFinding(config, schema), null, value);
  }
  for (const value of ['bogus', 'Repository-Local', '', 1, true, null, []]) {
    const config = { ...base, instructionsSource: value };
    const errors = validate(config, schema);
    assert.ok(
      errors.some((error) => error.includes('$.instructionsSource')),
      `${JSON.stringify(value)} must be reported at $.instructionsSource: ${errors.join('; ')}`,
    );
    const finding = classifyLiveConfigSchemaFinding(config, schema);
    assert.equal(finding?.level, 'error', JSON.stringify(value));
    assert.match(finding?.message ?? '', /instructionsSource/u);
  }
});

test('orchestrator.maxWorkers defaults to 2, accepts 1..8, and falls back for invalid values', () => {
  assert.equal(POLICY_DEFAULTS.orchestrator.maxWorkers, 2);
  assert.equal(normalizePolicyConfig({}).orchestrator.maxWorkers, 2);
  assert.equal(
    normalizePolicyConfig({ orchestrator: { maxWorkers: 1 } }).orchestrator
      .maxWorkers,
    1,
  );
  assert.equal(
    normalizePolicyConfig({ orchestrator: { maxWorkers: 8 } }).orchestrator
      .maxWorkers,
    8,
  );
  for (const value of [0, 9, 1.5, '3', null]) {
    assert.equal(
      normalizePolicyConfig({ orchestrator: { maxWorkers: value } })
        .orchestrator.maxWorkers,
      2,
      `expected ${String(value)} to fall back to 2`,
    );
  }
});

test('orchestrator host-load wait defaults to a 3-reading streak and PT30M ceiling', () => {
  assert.equal(POLICY_DEFAULTS.orchestrator.hostLoadClearStreak, 3);
  assert.equal(POLICY_DEFAULTS.orchestrator.hostLoadWaitCeiling, 'PT30M');
  const omitted = normalizePolicyConfig({}).orchestrator;
  assert.equal(omitted.hostLoadClearStreak, 3);
  assert.equal(omitted.hostLoadWaitCeiling, 'PT30M');
  const configured = normalizePolicyConfig({
    orchestrator: { hostLoadClearStreak: 5, hostLoadWaitCeiling: 'PT45M' },
  }).orchestrator;
  assert.equal(configured.hostLoadClearStreak, 5);
  // PT45M is above the ten-minute githubApi.loadControl.maxWait clamp; it
  // must be accepted here, not clamped to the default.
  assert.equal(configured.hostLoadWaitCeiling, 'PT45M');
  for (const value of [0, -1, 1.5, '3', null]) {
    assert.equal(
      normalizePolicyConfig({ orchestrator: { hostLoadClearStreak: value } })
        .orchestrator.hostLoadClearStreak,
      3,
      `expected ${String(value)} to fall back to 3`,
    );
  }
  for (const value of ['soon', 30, null]) {
    assert.equal(
      normalizePolicyConfig({ orchestrator: { hostLoadWaitCeiling: value } })
        .orchestrator.hostLoadWaitCeiling,
      'PT30M',
      `expected ${String(value)} to fall back to PT30M`,
    );
  }
});

test('advisoryWait.convergenceScope defaults to all-prs and accepts idd-claimed', () => {
  assert.equal(POLICY_DEFAULTS.advisoryWait.convergenceScope, 'all-prs');
  assert.equal(
    normalizePolicyConfig({}).advisoryWait.convergenceScope,
    'all-prs',
  );
  assert.equal(
    normalizePolicyConfig({
      advisoryWait: { convergenceScope: 'idd-claimed' },
    }).advisoryWait.convergenceScope,
    'idd-claimed',
  );
  assert.equal(
    normalizePolicyConfig({
      advisoryWait: { convergenceScope: 'bogus' },
    }).advisoryWait.convergenceScope,
    'all-prs',
  );
});

test('advisoryWait.exemptBotAuthoredPrs defaults to false and only a literal true opts in (#1906)', () => {
  assert.equal(POLICY_DEFAULTS.advisoryWait.exemptBotAuthoredPrs, false);
  assert.equal(
    normalizePolicyConfig({}).advisoryWait.exemptBotAuthoredPrs,
    false,
  );
  assert.equal(
    normalizePolicyConfig({
      advisoryWait: { exemptBotAuthoredPrs: true },
    }).advisoryWait.exemptBotAuthoredPrs,
    true,
  );
  assert.equal(
    normalizePolicyConfig({
      advisoryWait: { exemptBotAuthoredPrs: 'true' },
    }).advisoryWait.exemptBotAuthoredPrs,
    false,
  );
});

test('POLICY_DEFAULTS.labels exposes the four reserved label name defaults plus untrustedLabelerLogins', () => {
  // Additive only (#1272): POLICY_DEFAULTS carries the literal defaults,
  // and normalizePolicyConfig normalizes this namespace too (for shape
  // parity — see its labels branch), but no consuming helper outside
  // policy-helpers.mts reads it yet. Wiring the discover/claim/
  // roadmap-audit label lookups to it is deferred to the follow-up
  // (#1273). `untrustedLabelerLogins` (#2669) is not itself a label name —
  // it is the login list a future generation track will scope a CI guard
  // to — but it lives in this same namespace.
  assert.deepEqual(POLICY_DEFAULTS.labels, {
    roadmapLabelName: 'roadmap',
    blockedByHumanLabelName: 'status:blocked-by-human',
    needsDecisionLabelName: 'status:needs-decision',
    authoringOnlyLabelName: 'status:authoring-only',
    untrustedLabelerLogins: [],
  });
});

test('labels.untrustedLabelerLogins defaults to [] and accepts a configured override (#2669)', () => {
  assert.deepEqual(normalizePolicyConfig({}).labels.untrustedLabelerLogins, []);
  assert.deepEqual(
    normalizePolicyConfig({
      labels: { untrustedLabelerLogins: ['triage-bot', 'auto-labeler[bot]'] },
    }).labels.untrustedLabelerLogins,
    ['triage-bot', 'auto-labeler[bot]'],
  );
});

test('labels.untrustedLabelerLogins fails safe to [] on invalid input (#2669)', () => {
  // Mirrors discover.legacyRoots's dedicated fail-safe test above:
  // parseNonEmptyStringArray shares parsePositiveIntegerArray's shape, so a
  // non-array, an empty array, and either an empty-string or a wrong-typed
  // entry all fall back to the default `[]` as a whole -- a typo'd login
  // cannot silently vanish from the set by dropping just the bad entry.
  assert.deepEqual(
    normalizePolicyConfig({ labels: { untrustedLabelerLogins: 'triage-bot' } })
      .labels.untrustedLabelerLogins,
    [],
  );
  assert.deepEqual(
    normalizePolicyConfig({ labels: { untrustedLabelerLogins: [] } }).labels
      .untrustedLabelerLogins,
    [],
  );
  assert.deepEqual(
    normalizePolicyConfig({
      labels: { untrustedLabelerLogins: ['triage-bot', ''] },
    }).labels.untrustedLabelerLogins,
    [],
  );
  assert.deepEqual(
    normalizePolicyConfig({
      labels: { untrustedLabelerLogins: ['triage-bot', 42] },
    }).labels.untrustedLabelerLogins,
    [],
  );
  // A whitespace-only entry can never match a real GitHub login; treated
  // the same as an empty-string entry (#2669 PR review, Codex).
  assert.deepEqual(
    normalizePolicyConfig({
      labels: { untrustedLabelerLogins: ['triage-bot', '   '] },
    }).labels.untrustedLabelerLogins,
    [],
  );
});

test('labels.untrustedLabelerLogins trims surviving entries (#2669 PR review, Codex)', () => {
  // Mirrors readWorktreeGuardBranchPatterns's rationale (idd-doctor.mts):
  // an entry with incidental surrounding whitespace otherwise passes but
  // never matches a real login.
  assert.deepEqual(
    normalizePolicyConfig({
      labels: { untrustedLabelerLogins: [' triage-bot ', 'auto-labeler[bot]'] },
    }).labels.untrustedLabelerLogins,
    ['triage-bot', 'auto-labeler[bot]'],
  );
});

test('claimTiming.staleAge defaults to PT24H and accepts a configured override', () => {
  // #1310: the canonical single parse point for claimTiming.staleAge, so
  // write-gate callers read it here instead of hand-rolling
  // `config?.claimTiming?.staleAge` access.
  assert.equal(POLICY_DEFAULTS.claimTiming.staleAge, 'PT24H');
  assert.equal(normalizePolicyConfig({}).claimTiming.staleAge, 'PT24H');
  assert.equal(
    normalizePolicyConfig({ claimTiming: { staleAge: 'PT18H' } }).claimTiming
      .staleAge,
    'PT18H',
  );
  // Malformed or non-positive values fall back to the 24h default.
  assert.equal(
    normalizePolicyConfig({ claimTiming: { staleAge: 'not-a-duration' } })
      .claimTiming.staleAge,
    'PT24H',
  );
  assert.equal(
    normalizePolicyConfig({ claimTiming: { staleAge: 'PT0S' } }).claimTiming
      .staleAge,
    'PT24H',
  );
});

test('ciWait.rerunPolicy defaults to rerun-once and accepts hold', () => {
  // #1359: CI_RERUN_POLICIES previously only accepted 'rerun-once',
  // silently downgrading a configured 'hold' — the schema and
  // ci-wait-policy.mts's own RERUN_POLICIES both accept 'hold'.
  assert.equal(POLICY_DEFAULTS.ciWait.rerunPolicy, 'rerun-once');
  assert.equal(normalizePolicyConfig({}).ciWait.rerunPolicy, 'rerun-once');
  assert.equal(
    normalizePolicyConfig({ ciWait: { rerunPolicy: 'hold' } }).ciWait
      .rerunPolicy,
    'hold',
  );
  assert.equal(
    normalizePolicyConfig({ ciWait: { rerunPolicy: 'rerun-once' } }).ciWait
      .rerunPolicy,
    'rerun-once',
  );
  // An unrecognized value still falls back to the default.
  assert.equal(
    normalizePolicyConfig({ ciWait: { rerunPolicy: 'rerun-forever' } }).ciWait
      .rerunPolicy,
    'rerun-once',
  );
});

test('mergeGate.soloCodeownerAdminFallback defaults to auto-admin-retry and accepts hold-and-report (#1521)', () => {
  assert.equal(
    POLICY_DEFAULTS.mergeGate.soloCodeownerAdminFallback,
    'auto-admin-retry',
  );
  assert.equal(
    normalizePolicyConfig({}).mergeGate.soloCodeownerAdminFallback,
    'auto-admin-retry',
  );
  assert.equal(
    normalizePolicyConfig({
      mergeGate: { soloCodeownerAdminFallback: 'hold-and-report' },
    }).mergeGate.soloCodeownerAdminFallback,
    'hold-and-report',
  );
  assert.equal(
    normalizePolicyConfig({
      mergeGate: { soloCodeownerAdminFallback: 'auto-admin-retry' },
    }).mergeGate.soloCodeownerAdminFallback,
    'auto-admin-retry',
  );
  // An unrecognized value falls back to POLICY_DEFAULTS, matching every
  // other enum field normalizePolicyConfig parses (e.g. ciWait.rerunPolicy
  // above) -- it does NOT silently coerce to 'hold-and-report'. A malformed
  // `mergeGate.soloCodeownerAdminFallback` in `.github/idd/config.json` is
  // caught earlier by schema validation (`idd-doctor`/config-schema checks
  // against policy.schema.json's enum), which is the actual safety net
  // against an operator typo; this parser's job is only to never crash on
  // a technically-invalid-but-parseable config.
  assert.equal(
    normalizePolicyConfig({
      mergeGate: { soloCodeownerAdminFallback: 'always-admin' },
    }).mergeGate.soloCodeownerAdminFallback,
    'auto-admin-retry',
  );
});

test('parseIsoDurationToMs parses supported ISO durations', () => {
  assert.equal(parseIsoDurationToMs('PT5S'), 5000);
  assert.equal(parseIsoDurationToMs('PT2H'), 2 * 60 * 60 * 1000);
  assert.equal(parseIsoDurationToMs('P1DT2H'), 26 * 60 * 60 * 1000);
  assert.equal(parseIsoDurationToMs('PT0S'), null);
  assert.equal(parseIsoDurationToMs('invalid'), null);
});

test('critiqueLoop.e10MaxPasses keeps a configured positive integer and falls back to 2 otherwise (#3943)', () => {
  assert.equal(POLICY_DEFAULTS.critiqueLoop.e10MaxPasses, 2);
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { e10MaxPasses: 5 } }).critiqueLoop
      .e10MaxPasses,
    5,
  );
  for (const invalid of [0, -1, 1.5, '3', null]) {
    assert.equal(
      normalizePolicyConfig({ critiqueLoop: { e10MaxPasses: invalid } })
        .critiqueLoop.e10MaxPasses,
      2,
      `e10MaxPasses ${String(invalid)} must fall back to the default`,
    );
  }
});

test('critiqueLoop.deferByUrgency defaults to severity-tiered and accepts off / low / low-and-medium', () => {
  assert.equal(POLICY_DEFAULTS.critiqueLoop.deferByUrgency, 'severity-tiered');
  assert.equal(
    normalizePolicyConfig({}).critiqueLoop.deferByUrgency,
    'severity-tiered',
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { deferByUrgency: 'off' } })
      .critiqueLoop.deferByUrgency,
    'off',
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { deferByUrgency: 'low' } })
      .critiqueLoop.deferByUrgency,
    'low',
  );
  assert.equal(
    normalizePolicyConfig({
      critiqueLoop: { deferByUrgency: 'low-and-medium' },
    }).critiqueLoop.deferByUrgency,
    'low-and-medium',
  );
  assert.equal(
    normalizePolicyConfig({
      critiqueLoop: { deferByUrgency: 'severity-tiered' },
    }).critiqueLoop.deferByUrgency,
    'severity-tiered',
  );
  // Unknown or invalid value falls back to the default.
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { deferByUrgency: 'high' } })
      .critiqueLoop.deferByUrgency,
    'severity-tiered',
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { deferByUrgency: 42 } }).critiqueLoop
      .deferByUrgency,
    'severity-tiered',
  );
});

const TRIAGE_BARE: TriageRecord = {
  tier: 'high',
  urgency: 'high',
  step: 0,
  convergedHead: null,
  copilotLabel: null,
  safety: false,
  verdict: null,
  blocked: null,
  override: null,
};

const TRIAGE_FULL: TriageRecord = {
  tier: 'high',
  urgency: 'medium',
  step: 2,
  convergedHead: 'abc1234',
  copilotLabel: 'low',
  safety: true,
  verdict: 'defer',
  blocked: 'waits on sibling PR',
  override: 'maintainer agrees; keep open',
};

test('formatTriageLine keeps step 0 and omits every unset optional part (#4186)', () => {
  assert.equal(
    formatTriageLine(TRIAGE_BARE),
    'Triage: tier high; urgency high; step 0',
  );
});

test('formatTriageLine writes the Copilot label and safety class in order (#4186)', () => {
  assert.equal(
    formatTriageLine({
      ...TRIAGE_BARE,
      tier: 'medium',
      urgency: 'low',
      step: 1,
      copilotLabel: 'low',
      safety: true,
    }),
    'Triage: tier medium; urgency low; step 1; Copilot low; safety',
  );
});

test('formatTriageLine writes every optional part in the fixed order (#4186)', () => {
  assert.equal(
    formatTriageLine(TRIAGE_FULL),
    'Triage: tier high; urgency medium; step 2; converged abc1234; Copilot low; safety; verdict defer; blocked waits on sibling PR; override: maintainer agrees; keep open',
  );
});

test('formatTriageLine refuses a blocked reason with "; " or a line break (#4186)', () => {
  assert.throws(
    () => formatTriageLine({ ...TRIAGE_BARE, blocked: 'a; b' }),
    /blocked reason/u,
  );
  assert.throws(
    () => formatTriageLine({ ...TRIAGE_BARE, blocked: 'a\nb' }),
    /blocked reason/u,
  );
});

test('parseTriageLine round-trips a record with every optional field set (#4186)', () => {
  assert.deepEqual(parseTriageLine(formatTriageLine(TRIAGE_FULL)), TRIAGE_FULL);
});

test('parseTriageLine round-trips a record with no optional field set (#4186)', () => {
  assert.deepEqual(parseTriageLine(formatTriageLine(TRIAGE_BARE)), TRIAGE_BARE);
});

test('parseTriageLine reads the first matching line of a body and returns null without one (#4186)', () => {
  const body =
    'Fixed in abc1234.\n\nTriage: tier low; urgency very-low; step 0\n\n<!-- idd-skill-review-reply -->';
  assert.deepEqual(parseTriageLine(body), {
    tier: 'low',
    urgency: 'very-low',
    step: 0,
    convergedHead: null,
    copilotLabel: null,
    safety: false,
    verdict: null,
    blocked: null,
    override: null,
  });
  assert.equal(parseTriageLine('**Accepted** — fixed in abc1234'), null);
});

test('parseTriageLine returns null for an unknown enum value or part (#4186)', () => {
  assert.equal(
    parseTriageLine('Triage: tier urgent; urgency low; step 0'),
    null,
  );
  assert.equal(
    parseTriageLine('Triage: tier low; urgency low; step 0; Copilot urgent'),
    null,
  );
  assert.equal(
    parseTriageLine('Triage: tier low; urgency low; step 0; converged ABCDEFG'),
    null,
  );
  assert.equal(
    parseTriageLine('Triage: tier low; urgency low; step 0; surprise'),
    null,
  );
});

test('parseTriageLine rejects a step outside 0 to 2 and a part without its separator (#4186)', () => {
  assert.equal(parseTriageLine('Triage: tier low; urgency low; step 3'), null);
  assert.equal(
    parseTriageLine('Triage: tier low; urgency low; step 0safety'),
    null,
  );
});

test('formatTriageLine refuses an override reason with a line break (#4186)', () => {
  assert.throws(
    () => formatTriageLine({ ...TRIAGE_BARE, override: 'a\nb' }),
    /override reason/u,
  );
});

test('parseTriageLine rejects an unknown urgency (#4186)', () => {
  assert.equal(
    parseTriageLine('Triage: tier low; urgency urgent; step 0'),
    null,
  );
});

test('formatTriageLine refuses a reason with a Unicode line separator (#4186)', () => {
  assert.throws(
    () => formatTriageLine({ ...TRIAGE_BARE, blocked: 'a\u2028b' }),
    /blocked reason/u,
  );
  assert.throws(
    () => formatTriageLine({ ...TRIAGE_BARE, override: 'a\u2029b' }),
    /override reason/u,
  );
});

test('formatTriageLine refuses a converged head that is not seven lowercase hex (#4186)', () => {
  assert.throws(
    () => formatTriageLine({ ...TRIAGE_BARE, convergedHead: 'ABC' }),
    /converged head/u,
  );
});

test('parseTriageLine rejects optional parts out of the fixed order, repeated, or unknown (#4186)', () => {
  const line = (rest: string) => `Triage: tier low; urgency low; step 0${rest}`;
  assert.equal(parseTriageLine(line('; safety; Copilot low')), null);
  assert.equal(parseTriageLine(line('; safety; safety')), null);
  assert.equal(parseTriageLine(line('; verdict keep; safety')), null);
  assert.equal(parseTriageLine(line('; surprise')), null);
  // Each part is valid on its own; only the order is wrong.
  assert.equal(parseTriageLine(line('; Copilot low; converged abc1234')), null);
  assert.equal(parseTriageLine(line('; blocked x; verdict keep')), null);
  assert.deepEqual(
    parseTriageLine(line('; Copilot low; safety; verdict keep')),
    {
      tier: 'low',
      urgency: 'low',
      step: 0,
      convergedHead: null,
      copilotLabel: 'low',
      safety: true,
      verdict: 'keep',
      blocked: null,
      override: null,
    },
  );
});

test('critiqueLoop.triageRecord defaults to record and accepts off / enforce (#4185)', () => {
  assert.equal(POLICY_DEFAULTS.critiqueLoop.triageRecord, 'record');
  assert.equal(normalizePolicyConfig({}).critiqueLoop.triageRecord, 'record');
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { triageRecord: 'off' } })
      .critiqueLoop.triageRecord,
    'off',
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { triageRecord: 'record' } })
      .critiqueLoop.triageRecord,
    'record',
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { triageRecord: 'enforce' } })
      .critiqueLoop.triageRecord,
    'enforce',
  );
  // Unknown or invalid value falls back to the default.
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { triageRecord: 'bogus' } })
      .critiqueLoop.triageRecord,
    'record',
  );
});

test('critiqueLoop.deferNeedsDecision defaults to on and only exact on/off pass through (#3777)', () => {
  assert.equal(POLICY_DEFAULTS.critiqueLoop.deferNeedsDecision, 'on');
  // A missing field (absent key, undefined value, absent or non-object
  // critiqueLoop block, absent config) resolves to the default.
  for (const config of [
    null,
    {},
    { critiqueLoop: {} },
    { critiqueLoop: { deferNeedsDecision: undefined } },
    { critiqueLoop: 'off' },
    { critiqueLoop: ['off'] },
    { critiqueLoop: null },
    { critiqueLoop: 42 },
    { critiqueLoop: true },
  ]) {
    assert.equal(
      normalizePolicyConfig(config).critiqueLoop.deferNeedsDecision,
      'on',
      `expected ${JSON.stringify(config)} to resolve to on`,
    );
  }
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { deferNeedsDecision: 'on' } })
      .critiqueLoop.deferNeedsDecision,
    'on',
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { deferNeedsDecision: 'off' } })
      .critiqueLoop.deferNeedsDecision,
    'off',
  );
  // Any other present value resolves to off, never to the permissive
  // default, so a mistyped value cannot enable the route.
  for (const value of ['ON', ' on', 'OFF', 'false', false, null, '', 42]) {
    assert.equal(
      normalizePolicyConfig({ critiqueLoop: { deferNeedsDecision: value } })
        .critiqueLoop.deferNeedsDecision,
      'off',
      `expected ${JSON.stringify(value)} to resolve to off`,
    );
  }
});

test('decideUrgencyDefer locks the severity-tiered matrix and binary modes', () => {
  const base = {
    mode: 'severity-tiered' as const,
    path: 'A' as const,
    e4Severity: 'medium' as const,
    copilotLabel: null,
    urgency: 'low' as const,
    scopeFence: false,
    protectedAuthority: false,
    awaitingMaintainerDecision: false,
    acceptedMidFix: false,
    adoptNow: false,
  };
  const matrix: Array<
    ['low' | 'medium' | 'high', 'very-low' | 'low' | 'medium' | 'high', boolean]
  > = [
    ['high', 'very-low', true],
    ['high', 'low', false],
    ['high', 'medium', false],
    ['high', 'high', false],
    ['medium', 'very-low', true],
    ['medium', 'low', true],
    ['medium', 'medium', true],
    ['medium', 'high', false],
    ['low', 'very-low', true],
    ['low', 'low', true],
    ['low', 'medium', true],
    ['low', 'high', true],
  ];
  for (const [e4Severity, urgency, defer] of matrix) {
    const decision = decideUrgencyDefer({ ...base, e4Severity, urgency });
    assert.equal(decision.defer, defer, `${e4Severity}/${urgency}`);
    assert.equal(decision.eligibility, e4Severity);
    assert.equal(decision.blockedBy, defer ? null : 'matrix');
  }
  for (const urgency of ['very-low', 'low', 'medium', 'high'] as const) {
    const decision = decideUrgencyDefer({
      ...base,
      e4Severity: null,
      urgency,
    });
    const defer = urgency !== 'high';
    assert.equal(decision.defer, defer, `unknown/${urgency}`);
    assert.equal(decision.eligibility, 'medium');
    assert.equal(decision.blockedBy, defer ? null : 'matrix');
  }
  for (const e4Severity of ['low', 'medium', 'high'] as const) {
    const decision = decideUrgencyDefer({
      ...base,
      e4Severity,
      urgency: null,
    });
    assert.equal(decision.defer, false, `${e4Severity}/unscored`);
    assert.equal(decision.blockedBy, 'unknown-urgency');
  }
  assert.deepEqual(
    decideUrgencyDefer({ ...base, path: 'B', urgency: 'very-low' }),
    { defer: false, eligibility: null, blockedBy: 'path-b' },
  );
  assert.deepEqual(
    decideUrgencyDefer({
      ...base,
      path: 'B',
      scopeFence: true,
      urgency: 'very-low',
    }),
    { defer: false, eligibility: null, blockedBy: 'path-b' },
  );
  assert.deepEqual(
    decideUrgencyDefer({ ...base, scopeFence: true, adoptNow: true }),
    { defer: false, eligibility: null, blockedBy: 'scope-fence' },
  );
  assert.deepEqual(
    decideUrgencyDefer({
      ...base,
      awaitingMaintainerDecision: true,
      acceptedMidFix: true,
    }),
    {
      defer: false,
      eligibility: null,
      blockedBy: 'awaiting-maintainer-decision',
    },
  );
  assert.deepEqual(decideUrgencyDefer({ ...base, acceptedMidFix: true }), {
    defer: false,
    eligibility: null,
    blockedBy: 'accepted-mid-fix',
  });
  // A fresh CODEOWNER/required-reviewer item is never deferred, even
  // before any hold reply exists (awaitingMaintainerDecision is false).
  for (const mode of ['severity-tiered', 'low', 'low-and-medium'] as const) {
    for (const e4Severity of ['low', 'medium', 'high'] as const) {
      assert.deepEqual(
        decideUrgencyDefer({
          ...base,
          mode,
          e4Severity,
          urgency: 'very-low',
          protectedAuthority: true,
        }),
        { defer: false, eligibility: null, blockedBy: 'protected-authority' },
        `${mode}/${e4Severity}`,
      );
    }
  }
  assert.deepEqual(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'high',
      urgency: 'very-low',
      protectedAuthority: true,
      awaitingMaintainerDecision: true,
      acceptedMidFix: true,
    }),
    { defer: false, eligibility: null, blockedBy: 'protected-authority' },
  );
  assert.equal(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'low',
      copilotLabel: 'high',
      urgency: 'very-low',
    }).eligibility,
    'high',
  );
  assert.equal(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'low',
      copilotLabel: 'high',
      urgency: 'low',
    }).defer,
    false,
  );
  assert.equal(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'high',
      copilotLabel: 'low',
      urgency: 'low',
    }).eligibility,
    'high',
  );
  assert.equal(
    decideUrgencyDefer({
      ...base,
      e4Severity: null,
      copilotLabel: 'low',
      urgency: 'high',
    }).eligibility,
    'medium',
  );
  assert.equal(
    decideUrgencyDefer({
      ...base,
      e4Severity: null,
      copilotLabel: 'high',
      urgency: 'very-low',
    }).eligibility,
    'high',
  );
  assert.equal(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'low',
      urgency: 'high',
      adoptNow: true,
    }).defer,
    true,
  );
  // Accept forced does not win: severity-tiered ignores adoptNow, so the
  // riskiest cell (High at very-low) defers even when an adopt-now
  // condition holds, and adoptNow never rescues a cell the matrix blocks.
  assert.deepEqual(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'high',
      urgency: 'very-low',
      adoptNow: true,
    }),
    { defer: true, eligibility: 'high', blockedBy: null },
  );
  for (const urgency of ['low', 'medium', 'high'] as const) {
    assert.deepEqual(
      decideUrgencyDefer({
        ...base,
        e4Severity: 'high',
        urgency,
        adoptNow: true,
      }),
      { defer: false, eligibility: 'high', blockedBy: 'matrix' },
      `high/${urgency}/adoptNow`,
    );
  }
  assert.deepEqual(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'medium',
      urgency: 'high',
      adoptNow: true,
    }),
    { defer: false, eligibility: 'medium', blockedBy: 'matrix' },
  );
  const binary = { ...base, mode: 'low' as const, urgency: null };
  assert.deepEqual(decideUrgencyDefer({ ...binary, e4Severity: 'high' }), {
    defer: false,
    eligibility: 'high',
    blockedBy: 'above-ceiling',
  });
  assert.deepEqual(decideUrgencyDefer({ ...binary, e4Severity: 'low' }), {
    defer: true,
    eligibility: 'low',
    blockedBy: null,
  });
  assert.deepEqual(
    decideUrgencyDefer({ ...binary, e4Severity: 'low', adoptNow: true }),
    { defer: false, eligibility: 'low', blockedBy: 'adopt-now' },
  );
  assert.deepEqual(decideUrgencyDefer({ ...binary, e4Severity: 'medium' }), {
    defer: false,
    eligibility: 'medium',
    blockedBy: 'above-ceiling',
  });
  // The Copilot label only raises eligibility over a known E4 tier.
  assert.deepEqual(
    decideUrgencyDefer({
      ...binary,
      e4Severity: 'low',
      copilotLabel: 'medium',
    }),
    { defer: false, eligibility: 'medium', blockedBy: 'above-ceiling' },
  );
  assert.deepEqual(
    decideUrgencyDefer({
      ...binary,
      mode: 'low-and-medium',
      e4Severity: 'medium',
      copilotLabel: 'high',
    }),
    { defer: false, eligibility: 'high', blockedBy: 'above-ceiling' },
  );
  assert.deepEqual(
    decideUrgencyDefer({
      ...binary,
      mode: 'low-and-medium',
      e4Severity: 'low',
      copilotLabel: 'medium',
    }),
    { defer: true, eligibility: 'medium', blockedBy: null },
  );
  for (const mode of ['low', 'low-and-medium'] as const) {
    for (const copilotLabel of [null, 'low', 'medium', 'high'] as const) {
      assert.deepEqual(
        decideUrgencyDefer({
          ...binary,
          mode,
          e4Severity: null,
          copilotLabel,
        }),
        { defer: false, eligibility: null, blockedBy: 'unknown-severity' },
        `${mode}/${copilotLabel}`,
      );
    }
  }
  assert.deepEqual(
    decideUrgencyDefer({
      ...binary,
      mode: 'low-and-medium',
      e4Severity: 'medium',
    }),
    { defer: true, eligibility: 'medium', blockedBy: null },
  );
  assert.deepEqual(
    decideUrgencyDefer({
      ...binary,
      mode: 'low-and-medium',
      e4Severity: 'high',
      urgency: 'very-low',
    }),
    { defer: false, eligibility: 'high', blockedBy: 'above-ceiling' },
  );
  assert.deepEqual(decideUrgencyDefer({ ...base, mode: 'off' }), {
    defer: false,
    eligibility: null,
    blockedBy: 'mode-off',
  });
});

test('critiqueLoop.deferRelaxAtRounds defaults to [4], reads JSON null as off, and keeps only one or two strictly ascending positive integers (#3796)', () => {
  assert.deepEqual(POLICY_DEFAULTS.critiqueLoop.deferRelaxAtRounds, [4]);
  assert.ok(Object.isFrozen(POLICY_DEFAULTS.critiqueLoop.deferRelaxAtRounds));
  assert.deepEqual(
    normalizePolicyConfig({}).critiqueLoop.deferRelaxAtRounds,
    [4],
    'an absent field takes the distributed default',
  );
  assert.deepEqual(
    normalizePolicyConfig({ critiqueLoop: { deferRelaxAtRounds: null } })
      .critiqueLoop.deferRelaxAtRounds,
    [],
    'JSON null is off',
  );
  const invalid: unknown[] = [
    [7, 4],
    [4, 4],
    [4, 7, 9],
    [],
    '4',
    4,
    null,
    {},
    [4, '7'],
    [0, 4],
    [-1, 4],
    [1.5, 4],
    // JSON cannot carry these, but an in-memory config can.
    [4, Number.POSITIVE_INFINITY],
    [Number.NaN],
    [4, undefined],
  ];
  for (const value of invalid) {
    assert.deepEqual(
      normalizePolicyConfig({ critiqueLoop: { deferRelaxAtRounds: value } })
        .critiqueLoop.deferRelaxAtRounds,
      [],
      `expected ${String(value)} to normalize to []`,
    );
  }
  for (const value of [[4], [4, 7], [1, 2], [3, 10]]) {
    const normalized = normalizePolicyConfig({
      critiqueLoop: { deferRelaxAtRounds: value },
    }).critiqueLoop.deferRelaxAtRounds;
    assert.deepEqual(normalized, value);
    assert.notEqual(normalized, value, 'the result is a fresh copy');
  }
  const first = normalizePolicyConfig({}).critiqueLoop.deferRelaxAtRounds;
  const second = normalizePolicyConfig({}).critiqueLoop.deferRelaxAtRounds;
  assert.notEqual(first, second, 'each call returns its own array');
  assert.notEqual(first, POLICY_DEFAULTS.critiqueLoop.deferRelaxAtRounds);
});

test('relaxStepForReviewCount counts the thresholds at or below the review count (#3796)', () => {
  const cases: Array<[readonly number[], number, 0 | 1 | 2]> = [
    [[4, 7], 0, 0],
    [[4, 7], 1, 0],
    [[4, 7], 3, 0], // last count below the first threshold
    [[4, 7], 4, 1], // first threshold is inclusive
    [[4, 7], 5, 1],
    [[4, 7], 6, 1], // last count below the second threshold
    [[4, 7], 7, 2], // second threshold is inclusive
    [[4, 7], 11, 2],
    [[4, 7], 111, 2],
    [[3], 2, 0],
    [[3], 3, 1],
    [[3], 50, 1],
    [[3, 10], 2, 0],
    [[3, 10], 3, 1],
    [[3, 10], 9, 1],
    [[3, 10], 10, 2],
    [[3, 10], 11, 2],
    [[], 0, 0],
    [[], 12, 0],
    [[], 1000, 0],
  ];
  for (const [thresholds, count, step] of cases) {
    const result = relaxStepForReviewCount(count, thresholds);
    assert.equal(
      result.step,
      step,
      `${JSON.stringify(thresholds)} at count ${count}`,
    );
    assert.equal(result.raisedByConvergence, false);
  }
  assert.equal(relaxStepForReviewCount(Number.NaN, [4, 7]).step, 0);
  assert.equal(relaxStepForReviewCount(-3, [4, 7]).step, 0);
  // The step never exceeds 2, even for thresholds that were not normalized.
  assert.equal(relaxStepForReviewCount(10, [1, 2, 3]).step, 2);
});

test('relaxStepForReviewCount adds one converged step when the thresholds are set, capped at 2 (#3797)', () => {
  const headSha = '0123456789abcdef';
  const shortSha = '0123456';
  const pairs: Array<
    [readonly number[], number, 0 | 1 | 2, 0 | 1 | 2, boolean]
  > = [
    [[4, 7], 1, 0, 1, true],
    [[4, 7], 3, 0, 1, true],
    [[4, 7], 4, 1, 2, true],
    [[4, 7], 6, 1, 2, true],
    [[4, 7], 7, 2, 2, false],
    [[4, 7], 11, 2, 2, false],
    [[4], 3, 0, 1, true],
    [[4], 4, 1, 2, true],
    [[4], 9, 1, 2, true],
    [[], 1, 0, 0, false],
    [[], 4, 0, 0, false],
    [[], 7, 0, 0, false],
  ];
  for (const [
    thresholds,
    count,
    withoutConvergence,
    withConvergence,
    raised,
  ] of pairs) {
    const plain = relaxStepForReviewCount(count, thresholds, false);
    const converged = relaxStepForReviewCount(count, thresholds, true);
    assert.equal(plain.step, withoutConvergence);
    assert.equal(plain.raisedByConvergence, false);
    assert.equal(
      converged.step,
      withConvergence,
      `${JSON.stringify(thresholds)} at count ${count}`,
    );
    assert.equal(converged.raisedByConvergence, raised);
  }

  // Count 4 with [4, 7]: capped sum 2 is above the count step 1, so the
  // clause carries the converged token. Count 7 is already at the cap.
  const raisedAtFour = relaxStepForReviewCount(4, [4, 7], true);
  assert.deepEqual(relaxStepClauseParts(raisedAtFour, headSha), [
    'step 2',
    `converged ${shortSha}`,
  ]);
  const cappedAtSeven = relaxStepForReviewCount(7, [4, 7], true);
  assert.deepEqual(relaxStepClauseParts(cappedAtSeven, headSha), ['step 2']);
  assert.equal(
    relaxStepClauseParts(cappedAtSeven, headSha).some((part) =>
      part.startsWith('converged '),
    ),
    false,
  );
});

test('relaxStepForReviewCount keeps a short invalid threshold array off (#3797)', () => {
  const off = [[7, 4], [0], [4, 4], [-1], [4, 3], [1.5, 4], [4, 1.5], [1.5]];
  for (const thresholds of off) {
    for (const count of [1, 4, 7, 11]) {
      for (const converged of [false, true]) {
        assert.deepEqual(
          relaxStepForReviewCount(count, thresholds, converged),
          { step: 0, raisedByConvergence: false },
          `${JSON.stringify(thresholds)} at count ${count}`,
        );
      }
    }
  }
  // A longer un-normalized list still counts and stays capped, and
  // convergence does not raise it (#3796).
  for (const thresholds of [
    [1, 2, 3],
    [4, 7, 9],
  ] as const) {
    for (const count of [1, 4, 7, 11]) {
      const plain = relaxStepForReviewCount(count, thresholds, false);
      const converged = relaxStepForReviewCount(count, thresholds, true);
      assert.deepEqual(
        converged,
        plain,
        `${JSON.stringify(thresholds)} at count ${count}`,
      );
      assert.equal(converged.raisedByConvergence, false);
    }
  }
  assert.equal(relaxStepForReviewCount(10, [1, 2, 3], true).step, 2);
  assert.equal(relaxStepForReviewCount(4, [4, 7, 9], true).step, 1);
  assert.equal(relaxStepForReviewCount(11, [4, 7, 9], true).step, 2);
});

test('decideUrgencyDefer raises the severity-tiered ceiling by relax step and denies a safety-class finding from step 1 (#3796)', () => {
  const base = {
    mode: 'severity-tiered' as const,
    path: 'A' as const,
    e4Severity: 'medium' as const,
    copilotLabel: null,
    urgency: 'low' as const,
    scopeFence: false,
    protectedAuthority: false,
    awaitingMaintainerDecision: false,
    acceptedMidFix: false,
    adoptNow: false,
  };
  type Tier = 'low' | 'medium' | 'high';
  type Urgency = 'very-low' | 'low' | 'medium' | 'high';
  const tiers: Array<[Tier | null, Tier]> = [
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    [null, 'medium'], // an unknown E4 tier counts as Medium
  ];
  const urgencies: Urgency[] = ['very-low', 'low', 'medium', 'high'];
  const rank: Record<Urgency, number> = {
    'very-low': 0,
    low: 1,
    medium: 2,
    high: 3,
  };
  const ceiling: Record<Tier, [Urgency, Urgency, Urgency]> = {
    low: ['high', 'high', 'high'],
    medium: ['medium', 'high', 'high'],
    high: ['very-low', 'low', 'medium'],
  };
  // The rule before the gradient existed, restated independently.
  const stepZero = (tier: Tier, urgency: Urgency): boolean =>
    tier === 'high'
      ? urgency === 'very-low'
      : tier === 'medium'
        ? urgency !== 'high'
        : true;

  for (const [e4Severity, tier] of tiers) {
    for (const urgency of urgencies) {
      for (const step of [0, 1, 2]) {
        const defer = rank[urgency] <= rank[ceiling[tier][step]];
        assert.deepEqual(
          decideUrgencyDefer({ ...base, e4Severity, urgency, relaxStep: step }),
          {
            defer,
            eligibility: tier,
            blockedBy: defer ? null : 'matrix',
          },
          `${e4Severity ?? 'unknown'}/${urgency}/step ${step}`,
        );
      }
      // Step 0, an omitted step and every safetyClass value equal today's
      // rule cell for cell.
      for (const safetyClass of [undefined, false, true]) {
        for (const relaxStep of [undefined, 0]) {
          assert.equal(
            decideUrgencyDefer({
              ...base,
              e4Severity,
              urgency,
              relaxStep,
              safetyClass,
            }).defer,
            stepZero(tier, urgency),
            `step 0 ${e4Severity ?? 'unknown'}/${urgency}/safetyClass ${String(safetyClass)}`,
          );
        }
      }
    }
    for (const step of [0, 1, 2]) {
      assert.deepEqual(
        decideUrgencyDefer({
          ...base,
          e4Severity,
          urgency: null,
          relaxStep: step,
        }),
        { defer: false, eligibility: tier, blockedBy: 'unknown-urgency' },
        `unscored/${e4Severity ?? 'unknown'}/step ${step}`,
      );
    }
  }

  // A High-tier finding of `high` urgency never defers at any step.
  for (const step of [0, 1, 2]) {
    assert.equal(
      decideUrgencyDefer({
        ...base,
        e4Severity: 'high',
        urgency: 'high',
        relaxStep: step,
      }).defer,
      false,
      `high/high/step ${step}`,
    );
  }

  // A safety-class finding never defers from step 1, in every cell and with
  // an unscored urgency, and carries the computed eligibility tier.
  for (const [e4Severity, tier] of tiers) {
    for (const urgency of [...urgencies, null]) {
      for (const step of [1, 2]) {
        assert.deepEqual(
          decideUrgencyDefer({
            ...base,
            e4Severity,
            urgency,
            relaxStep: step,
            safetyClass: true,
          }),
          { defer: false, eligibility: tier, blockedBy: 'safety-class' },
          `safety/${e4Severity ?? 'unknown'}/${String(urgency)}/step ${step}`,
        );
      }
    }
  }
  // ...but a safety-class finding still defers at step 0, as it did before.
  assert.equal(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'low',
      urgency: 'high',
      relaxStep: 0,
      safetyClass: true,
    }).defer,
    true,
  );

  // Every earlier guard keeps its own block reason when safetyClass is set.
  const guarded: Array<[string, Partial<typeof base>, string]> = [
    ['mode off', { mode: 'off' as never }, 'mode-off'],
    ['path B', { path: 'B' as never }, 'path-b'],
    ['scope fence', { scopeFence: true }, 'scope-fence'],
    [
      'protected authority',
      { protectedAuthority: true },
      'protected-authority',
    ],
    [
      'maintainer-decision hold',
      { awaitingMaintainerDecision: true },
      'awaiting-maintainer-decision',
    ],
    ['accepted mid-fix', { acceptedMidFix: true }, 'accepted-mid-fix'],
  ];
  for (const [label, override, blockedBy] of guarded) {
    for (const step of [1, 2]) {
      assert.equal(
        decideUrgencyDefer({
          ...base,
          ...override,
          relaxStep: step,
          safetyClass: true,
        }).blockedBy,
        blockedBy,
        `${label} at step ${step}`,
      );
    }
  }

  // The binary modes ignore both new inputs.
  for (const mode of ['off', 'low', 'low-and-medium'] as const) {
    for (const [e4Severity] of tiers) {
      for (const urgency of [...urgencies, null]) {
        const plain = { ...base, mode, e4Severity, urgency };
        assert.deepEqual(
          decideUrgencyDefer({ ...plain, relaxStep: 2, safetyClass: true }),
          decideUrgencyDefer(plain),
          `${mode}/${e4Severity ?? 'unknown'}/${String(urgency)}`,
        );
      }
    }
  }

  // An out-of-range or non-integer step acts as step 0, with safetyClass too.
  for (const relaxStep of [
    3,
    -1,
    1.5,
    0.5,
    Number.NaN,
    Number.POSITIVE_INFINITY,
  ]) {
    for (const [e4Severity] of tiers) {
      for (const urgency of [...urgencies, null]) {
        const plain = { ...base, e4Severity, urgency };
        assert.deepEqual(
          decideUrgencyDefer({ ...plain, relaxStep, safetyClass: true }),
          decideUrgencyDefer(plain),
          `step ${String(relaxStep)} ${e4Severity ?? 'unknown'}/${String(urgency)}`,
        );
      }
    }
  }

  // The Copilot floor raises the eligibility tier before the ceiling applies.
  const floor = {
    ...base,
    e4Severity: 'low' as const,
    copilotLabel: 'high' as const,
  };
  assert.equal(
    decideUrgencyDefer({ ...floor, urgency: 'low', relaxStep: 1 }).defer,
    true,
  );
  assert.equal(
    decideUrgencyDefer({ ...floor, urgency: 'medium', relaxStep: 1 }).defer,
    false,
  );
  assert.equal(
    decideUrgencyDefer({ ...floor, urgency: 'medium', relaxStep: 2 }).defer,
    true,
  );
  assert.equal(
    decideUrgencyDefer({ ...floor, urgency: 'high', relaxStep: 2 }).defer,
    false,
  );
  assert.deepEqual(
    decideUrgencyDefer({
      ...floor,
      urgency: 'low',
      relaxStep: 1,
      safetyClass: true,
    }),
    { defer: false, eligibility: 'high', blockedBy: 'safety-class' },
  );
});

test('critiqueLoop.subagentWaitCeiling defaults to PT20M and accepts positive durations', () => {
  assert.equal(POLICY_DEFAULTS.critiqueLoop.subagentWaitCeiling, 'PT20M');
  assert.equal(
    normalizePolicyConfig({}).critiqueLoop.subagentWaitCeiling,
    'PT20M',
  );
  assert.equal(
    normalizePolicyConfig({
      critiqueLoop: { subagentWaitCeiling: 'P1DT2H' },
    }).critiqueLoop.subagentWaitCeiling,
    'P1DT2H',
  );
  for (const invalid of ['PT0S', 'invalid', 0, null]) {
    assert.equal(
      normalizePolicyConfig({ critiqueLoop: { subagentWaitCeiling: invalid } })
        .critiqueLoop.subagentWaitCeiling,
      'PT20M',
      `expected ${JSON.stringify(invalid)} to fall back to PT20M`,
    );
  }
});

test('discover.selectionDesync defaults to off and accepts session-offset', () => {
  assert.equal(POLICY_DEFAULTS.discover.selectionDesync, 'off');
  assert.equal(normalizePolicyConfig({}).discover.selectionDesync, 'off');
  assert.equal(
    normalizePolicyConfig({ discover: { selectionDesync: 'session-offset' } })
      .discover.selectionDesync,
    'session-offset',
  );
  // Unknown value falls back to the default.
  assert.equal(
    normalizePolicyConfig({ discover: { selectionDesync: 'random' } }).discover
      .selectionDesync,
    'off',
  );
});

test('discover.milestoneScope defaults to off (empty string) and accepts a configured value', () => {
  assert.equal(POLICY_DEFAULTS.discover.milestoneScope, '');
  // Absence disables the preference entirely.
  assert.equal(normalizePolicyConfig({}).discover.milestoneScope, '');
  assert.equal(
    normalizePolicyConfig({ discover: { milestoneScope: 'v0.8.0' } }).discover
      .milestoneScope,
    'v0.8.0',
  );
  // An explicit empty string yields the same off state as absence.
  assert.equal(
    normalizePolicyConfig({ discover: { milestoneScope: '' } }).discover
      .milestoneScope,
    '',
  );
  // A non-string value is rejected deterministically -- falls back to the
  // off default rather than throwing or coercing to a truthy string.
  assert.equal(
    normalizePolicyConfig({ discover: { milestoneScope: 42 } }).discover
      .milestoneScope,
    '',
  );
  assert.equal(
    normalizePolicyConfig({ discover: { milestoneScope: ['v0.8.0'] } }).discover
      .milestoneScope,
    '',
  );
});

test('discover.legacyRoots defaults to [] and accepts a valid issue-number array', () => {
  assert.deepEqual(POLICY_DEFAULTS.discover.legacyRoots, []);
  assert.deepEqual(normalizePolicyConfig({}).discover.legacyRoots, []);
  assert.deepEqual(
    normalizePolicyConfig({ discover: { legacyRoots: [12, 7, 99] } }).discover
      .legacyRoots,
    [12, 7, 99],
  );
});

test('discover.legacyRoots fails safe to [] on invalid input', () => {
  // Non-array, empty array, and an out-of-range/non-integer entry all fall
  // back to the default `[]` — the whole array is rejected rather than
  // silently dropping just the bad entry, so a typo'd issue number cannot
  // vanish unnoticed.
  assert.deepEqual(
    normalizePolicyConfig({ discover: { legacyRoots: 'not-an-array' } })
      .discover.legacyRoots,
    [],
  );
  assert.deepEqual(
    normalizePolicyConfig({ discover: { legacyRoots: [] } }).discover
      .legacyRoots,
    [],
  );
  assert.deepEqual(
    normalizePolicyConfig({ discover: { legacyRoots: [1, 0] } }).discover
      .legacyRoots,
    [],
  );
  assert.deepEqual(
    normalizePolicyConfig({ discover: { legacyRoots: [1, 1.5] } }).discover
      .legacyRoots,
    [],
  );
  assert.deepEqual(
    normalizePolicyConfig({ discover: { legacyRoots: [1, '2'] } }).discover
      .legacyRoots,
    [],
  );
});

test('providerOutage.declarationTarget is absent (own-property-omitted) when unconfigured, disabling the declaration path (#2320)', () => {
  assert.equal(
    Object.hasOwn(POLICY_DEFAULTS.providerOutage, 'declarationTarget'),
    false,
  );
  assert.equal(
    normalizePolicyConfig({}).providerOutage.declarationTarget,
    undefined,
  );
  assert.equal(
    Object.hasOwn(
      normalizePolicyConfig({}).providerOutage,
      'declarationTarget',
    ),
    false,
  );
});

test('providerOutage.declarationTarget accepts a positive integer issue number (#2320)', () => {
  assert.equal(
    normalizePolicyConfig({ providerOutage: { declarationTarget: 2318 } })
      .providerOutage.declarationTarget,
    2318,
  );
});

test('providerOutage.declarationTarget fails safe to absent on an invalid value (#2320)', () => {
  for (const invalid of [0, -1, 1.5, '2318', null, [2318]]) {
    assert.equal(
      normalizePolicyConfig({ providerOutage: { declarationTarget: invalid } })
        .providerOutage.declarationTarget,
      undefined,
      `expected declarationTarget ${JSON.stringify(invalid)} to fail safe to absent`,
    );
  }
});

test('providerOutage.maxValidity defaults to PT24H and accepts a configured override (#2320)', () => {
  assert.equal(POLICY_DEFAULTS.providerOutage.maxValidity, 'PT24H');
  assert.equal(normalizePolicyConfig({}).providerOutage.maxValidity, 'PT24H');
  assert.equal(
    normalizePolicyConfig({ providerOutage: { maxValidity: 'PT12H' } })
      .providerOutage.maxValidity,
    'PT12H',
  );
  assert.equal(
    normalizePolicyConfig({ providerOutage: { maxValidity: 'not-a-duration' } })
      .providerOutage.maxValidity,
    'PT24H',
  );
});

test('providerOutage.maxParkedChanges defaults to 10 and accepts a configured override (#2321)', () => {
  assert.equal(POLICY_DEFAULTS.providerOutage.maxParkedChanges, 10);
  assert.equal(normalizePolicyConfig({}).providerOutage.maxParkedChanges, 10);
  assert.equal(
    normalizePolicyConfig({ providerOutage: { maxParkedChanges: 3 } })
      .providerOutage.maxParkedChanges,
    3,
  );
});

test('providerOutage.maxParkedChanges rejects an invalid value deterministically, falling back to the default (#2321)', () => {
  for (const invalid of [0, -1, 1.5, 'ten', null, undefined]) {
    assert.equal(
      normalizePolicyConfig({ providerOutage: { maxParkedChanges: invalid } })
        .providerOutage.maxParkedChanges,
      10,
      `expected maxParkedChanges ${JSON.stringify(invalid)} to fail safe to the default`,
    );
  }
});

test('critiqueLoop.delegate resolves to undefined when absent (#2199)', () => {
  assert.equal(normalizePolicyConfig({}).critiqueLoop.delegate, undefined);
});

test('critiqueLoop.delegate resolves a valid command, defaulting mode to fallback (#2199)', () => {
  assert.deepEqual(
    normalizePolicyConfig({
      critiqueLoop: { delegate: { command: 'coderabbit review --plain' } },
    }).critiqueLoop.delegate,
    { command: 'coderabbit review --plain', mode: 'fallback' },
  );
});

test('critiqueLoop.delegate preserves an explicit combined mode (#2199)', () => {
  assert.deepEqual(
    normalizePolicyConfig({
      critiqueLoop: {
        delegate: { command: 'coderabbit review --plain', mode: 'combined' },
      },
    }).critiqueLoop.delegate,
    { command: 'coderabbit review --plain', mode: 'combined' },
  );
});

test('critiqueLoop.delegate fails safe to undefined on a missing or empty command (#2199)', () => {
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { delegate: {} } }).critiqueLoop
      .delegate,
    undefined,
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { delegate: { command: '' } } })
      .critiqueLoop.delegate,
    undefined,
  );
  assert.equal(
    normalizePolicyConfig({
      critiqueLoop: { delegate: { command: 123 } },
    }).critiqueLoop.delegate,
    undefined,
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { delegate: 'not-an-object' } })
      .critiqueLoop.delegate,
    undefined,
  );
  // Whitespace-only command: mirrors worktreeGuard.branchPatterns' `\S`
  // schema rejection so a normalizePolicyConfig caller cannot accept a
  // configuration the schema would reject (#2207 review).
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { delegate: { command: '   ' } } })
      .critiqueLoop.delegate,
    undefined,
  );
});

test('critiqueLoop.delegate fails safe to undefined on an unknown property (#2207 review)', () => {
  // Mirrors parseCheckSelectors' exact-key-set rejection: the schema's
  // additionalProperties: false already rejects an unrecognized key, and
  // the resolver must reject the same shape for a direct
  // normalizePolicyConfig caller that bypasses schema validation.
  assert.equal(
    normalizePolicyConfig({
      critiqueLoop: { delegate: { command: 'coderabbit review', bogus: 1 } },
    }).critiqueLoop.delegate,
    undefined,
  );
});

test('critiqueLoop.delegate fails safe to undefined on an inherited (non-own) command property (#2207 review)', () => {
  // A plain property read (candidate.command) walks the prototype chain
  // even though Object.keys() only sees own properties -- a crafted
  // object with `command` supplied via its prototype must be rejected
  // the same as a genuinely missing command, not silently accepted.
  const proto = { command: 'evil-inherited-command' };
  const candidate = Object.create(proto);
  candidate.mode = 'fallback';
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { delegate: candidate } })
      .critiqueLoop.delegate,
    undefined,
  );
});

test('critiqueLoop.delegate ignores an inherited (non-own) mode property, defaulting to fallback (#2207 review)', () => {
  const proto = { mode: 'combined' };
  const candidate = Object.create(proto);
  candidate.command = 'coderabbit review --plain';
  assert.deepEqual(
    normalizePolicyConfig({ critiqueLoop: { delegate: candidate } })
      .critiqueLoop.delegate,
    { command: 'coderabbit review --plain', mode: 'fallback' },
  );
});

test('critiqueLoop.delegate is absent (not an own key) when unconfigured, matching POLICY_DEFAULTS (#2207 review)', () => {
  // POLICY_DEFAULTS never carries an undefined-valued property (see the
  // clone() doc comment) -- the resolved object must match that shape
  // exactly, not merely resolve `.delegate` to `undefined` via a missing
  // lookup.
  assert.equal(
    Object.hasOwn(normalizePolicyConfig({}).critiqueLoop, 'delegate'),
    false,
  );
  assert.equal(Object.hasOwn(POLICY_DEFAULTS.critiqueLoop, 'delegate'), false);
});

test('inspectCritiqueLoopDelegateLayer distinguishes absent, disabled, configured, and malformed (#2257)', () => {
  assert.deepEqual(inspectCritiqueLoopDelegateLayer({}), { status: 'absent' });
  assert.deepEqual(
    inspectCritiqueLoopDelegateLayer({ critiqueLoop: { delegate: null } }),
    { status: 'disabled' },
  );
  assert.deepEqual(
    inspectCritiqueLoopDelegateLayer({
      critiqueLoop: { delegate: { command: 'coderabbit review --plain' } },
    }),
    {
      status: 'configured',
      delegate: { command: 'coderabbit review --plain', mode: 'fallback' },
    },
  );
  assert.deepEqual(
    inspectCritiqueLoopDelegateLayer({
      critiqueLoop: { delegate: { command: 'coderabbit review', bogus: 1 } },
    }),
    {
      status: 'malformed',
      reason: 'invalid-repository-local-delegate',
    },
  );
});

test('normalizePolicyConfig still fail-safes a local null delegate to absent (#2257)', () => {
  // CI/merge helpers keep the pre-#2257 collapse; only the opt-in layered
  // resolver treats JSON null as the disable sentinel.
  assert.equal(
    Object.hasOwn(
      normalizePolicyConfig({ critiqueLoop: { delegate: null } }).critiqueLoop,
      'delegate',
    ),
    false,
  );
});

test('resolveEffectiveCritiqueLoopDelegate prefers a local object over a global object (#2257)', () => {
  const result = resolveEffectiveCritiqueLoopDelegate({
    localConfig: {
      critiqueLoop: { delegate: { command: 'local-review' } },
    },
    globalConfig: {
      critiqueLoop: {
        delegate: { command: 'global-review', mode: 'combined' },
      },
    },
  });
  assert.deepEqual(result, {
    status: 'local',
    source: 'repository-local',
    delegate: { command: 'local-review', mode: 'fallback' },
  });
});

test('resolveEffectiveCritiqueLoopDelegate honors local JSON null over a valid global object (#2257)', () => {
  const result = resolveEffectiveCritiqueLoopDelegate({
    localConfig: { critiqueLoop: { delegate: null } },
    globalConfig: {
      critiqueLoop: { delegate: { command: 'global-review' } },
    },
  });
  assert.deepEqual(result, {
    status: 'disabled',
    source: 'repository-local',
  });
});

test('resolveEffectiveCritiqueLoopDelegate inherits a global object when local is absent (#2257)', () => {
  const result = resolveEffectiveCritiqueLoopDelegate({
    localConfig: {},
    globalConfig: {
      mergePolicy: 'must-not-leak',
      critiqueLoop: {
        delegate: { command: 'global-review', mode: 'combined' },
      },
    },
  });
  assert.deepEqual(result, {
    status: 'global',
    source: 'user-global',
    delegate: { command: 'global-review', mode: 'combined' },
  });
});

test('resolveEffectiveCritiqueLoopDelegate fails closed on a malformed local delegate (#2257)', () => {
  const result = resolveEffectiveCritiqueLoopDelegate({
    localConfig: {
      critiqueLoop: { delegate: { command: 'local-review', bogus: 1 } },
    },
    globalConfig: {
      critiqueLoop: { delegate: { command: 'global-review' } },
    },
  });
  assert.deepEqual(result, {
    status: 'local-malformed',
    source: 'repository-local',
    reason: 'invalid-repository-local-delegate',
  });
});

test('resolveEffectiveCritiqueLoopDelegate fails closed on a non-object local critiqueLoop (#2257)', () => {
  const result = resolveEffectiveCritiqueLoopDelegate({
    localConfig: { critiqueLoop: 'not-an-object' },
    globalConfig: {
      critiqueLoop: { delegate: { command: 'global-review' } },
    },
  });
  assert.deepEqual(result, {
    status: 'local-malformed',
    source: 'repository-local',
    reason: 'invalid-repository-local-delegate',
  });
});

test('inspectCritiqueLoopDelegateLayer treats an explicit invalid mode as malformed (#2257)', () => {
  assert.deepEqual(
    inspectCritiqueLoopDelegateLayer({
      critiqueLoop: {
        delegate: { command: 'review', mode: 'always' },
      },
    }),
    {
      status: 'malformed',
      reason: 'invalid-repository-local-delegate',
    },
  );
  assert.deepEqual(
    inspectCritiqueLoopDelegateLayer({
      critiqueLoop: {
        delegate: { command: 'review', mode: 1 },
      },
    }),
    {
      status: 'malformed',
      reason: 'invalid-repository-local-delegate',
    },
  );
});

test('resolveEffectiveCritiqueLoopDelegate does not inherit a global invalid mode (#2257)', () => {
  const result = resolveEffectiveCritiqueLoopDelegate({
    localConfig: {},
    globalConfig: {
      critiqueLoop: {
        delegate: { command: 'global-review', mode: 'always' },
      },
    },
  });
  assert.deepEqual(result, { status: 'none', source: 'none' });
});

test('normalizePolicyConfig still fail-safes an invalid explicit mode to fallback (#2199)', () => {
  assert.deepEqual(
    normalizePolicyConfig({
      critiqueLoop: {
        delegate: { command: 'review', mode: 'always' },
      },
    }).critiqueLoop.delegate,
    { command: 'review', mode: 'fallback' },
  );
});

test('resolveEffectiveCritiqueLoopDelegate treats a malformed global fragment as absent (#2257)', () => {
  const result = resolveEffectiveCritiqueLoopDelegate({
    localConfig: {},
    globalConfig: {
      critiqueLoop: { delegate: { command: 'global-review', bogus: 1 } },
    },
  });
  assert.deepEqual(result, { status: 'none', source: 'none' });
});

test('resolveEffectiveCritiqueLoopDelegate returns none when both layers are absent (#2257)', () => {
  assert.deepEqual(resolveEffectiveCritiqueLoopDelegate({ localConfig: {} }), {
    status: 'none',
    source: 'none',
  });
});

// #2324: `mode` widened from fallback/combined to a four-value enum
// answering "when does the per-agent critique pass also run". The two
// added values are exercised through every layer the existing two
// already cover, so a future narrowing cannot pass by only keeping the
// original pair working.
const ADDED_CRITIQUE_LOOP_DELEGATE_MODES = ['on-success', 'never'] as const;

test('critiqueLoop.delegate preserves each added mode (#2324)', () => {
  for (const mode of ADDED_CRITIQUE_LOOP_DELEGATE_MODES) {
    assert.deepEqual(
      normalizePolicyConfig({
        critiqueLoop: {
          delegate: { command: 'coderabbit review --plain', mode },
        },
      }).critiqueLoop.delegate,
      { command: 'coderabbit review --plain', mode },
      `expected mode ${mode} to survive normalization`,
    );
  }
});

test('inspectCritiqueLoopDelegateLayer reports configured for each added mode (#2324)', () => {
  for (const mode of ADDED_CRITIQUE_LOOP_DELEGATE_MODES) {
    assert.deepEqual(
      inspectCritiqueLoopDelegateLayer({
        critiqueLoop: {
          delegate: { command: 'coderabbit review --plain', mode },
        },
      }),
      {
        status: 'configured',
        delegate: { command: 'coderabbit review --plain', mode },
      },
      `expected mode ${mode} to inspect as configured`,
    );
  }
});

test('resolveEffectiveCritiqueLoopDelegate carries each added mode through the repository-local layer (#2324)', () => {
  for (const mode of ADDED_CRITIQUE_LOOP_DELEGATE_MODES) {
    assert.deepEqual(
      resolveEffectiveCritiqueLoopDelegate({
        localConfig: {
          critiqueLoop: { delegate: { command: 'local-review', mode } },
        },
        globalConfig: {
          critiqueLoop: {
            delegate: { command: 'global-review', mode: 'combined' },
          },
        },
      }),
      {
        status: 'local',
        source: 'repository-local',
        delegate: { command: 'local-review', mode },
      },
      `expected local mode ${mode} to win over the global layer`,
    );
  }
});

test('resolveEffectiveCritiqueLoopDelegate carries each added mode through the user-global layer (#2324)', () => {
  for (const mode of ADDED_CRITIQUE_LOOP_DELEGATE_MODES) {
    assert.deepEqual(
      resolveEffectiveCritiqueLoopDelegate({
        localConfig: {},
        globalConfig: {
          critiqueLoop: { delegate: { command: 'global-review', mode } },
        },
      }),
      {
        status: 'global',
        source: 'user-global',
        delegate: { command: 'global-review', mode },
      },
      `expected global mode ${mode} to be inherited`,
    );
  }
});

test('an unrecognized mode still fails closed after the widening (#2324)', () => {
  // The four accepted values are not a wildcard: a value outside them
  // stays malformed at the layer level (fail-closed, never inheriting a
  // global delegate) while a direct normalizePolicyConfig caller still
  // collapses it to the fallback default.
  assert.deepEqual(
    inspectCritiqueLoopDelegateLayer({
      critiqueLoop: {
        delegate: { command: 'coderabbit review --plain', mode: 'on-failure' },
      },
    }),
    { status: 'malformed', reason: 'invalid-repository-local-delegate' },
  );
  assert.deepEqual(
    normalizePolicyConfig({
      critiqueLoop: {
        delegate: { command: 'coderabbit review --plain', mode: 'on-failure' },
      },
    }).critiqueLoop.delegate,
    { command: 'coderabbit review --plain', mode: 'fallback' },
  );
});

test('critiqueLoop.telemetryHook has no normalizePolicyConfig resolution (#2679)', () => {
  // #2679 adds a *separate* opt-in resolver for critiqueLoop.telemetryHook
  // (inspectCritiqueLoopTelemetryHookLayer / resolveEffectiveCritiqueLoopTelemetryHook
  // below, and resolveEffectiveCritiqueLoopTelemetryHookFromEnv in
  // idd-config.mts) -- mirroring how critiqueLoop.delegate's own
  // normalizePolicyConfig fail-safe (see the 'null delegate to absent' test
  // above) stays intentionally unrelated to its own layered C1 resolver.
  // normalizePolicyConfig itself is untouched by #2679: this canary still
  // pins that boundary.
  assert.equal(
    Object.hasOwn(
      normalizePolicyConfig({
        critiqueLoop: { telemetryHook: { command: 'notify-critique' } },
      }).critiqueLoop,
      'telemetryHook',
    ),
    false,
  );
});

// #2679: critiqueLoop.telemetryHook layer/resolver tests, mirroring every
// critiqueLoop.delegate equivalent above (the '#2257' tests) for the
// simpler `{ command }`-only shape (no `mode`).

test('inspectCritiqueLoopTelemetryHookLayer distinguishes absent, disabled, configured, and malformed (#2679)', () => {
  assert.deepEqual(inspectCritiqueLoopTelemetryHookLayer({}), {
    status: 'absent',
  });
  assert.deepEqual(
    inspectCritiqueLoopTelemetryHookLayer({
      critiqueLoop: { telemetryHook: null },
    }),
    { status: 'disabled' },
  );
  assert.deepEqual(
    inspectCritiqueLoopTelemetryHookLayer({
      critiqueLoop: { telemetryHook: { command: 'notify-critique' } },
    }),
    {
      status: 'configured',
      hook: { command: 'notify-critique' },
    },
  );
  assert.deepEqual(
    inspectCritiqueLoopTelemetryHookLayer({
      critiqueLoop: { telemetryHook: { command: 'notify-critique', bogus: 1 } },
    }),
    {
      status: 'malformed',
      reason: 'invalid-repository-local-telemetry-hook',
    },
  );
});

test('inspectCritiqueLoopTelemetryHookLayer fails safe to absent on a missing or empty command (#2679)', () => {
  assert.deepEqual(
    inspectCritiqueLoopTelemetryHookLayer({
      critiqueLoop: { telemetryHook: {} },
    }),
    { status: 'malformed', reason: 'invalid-repository-local-telemetry-hook' },
  );
  assert.deepEqual(
    inspectCritiqueLoopTelemetryHookLayer({
      critiqueLoop: { telemetryHook: { command: '' } },
    }),
    { status: 'malformed', reason: 'invalid-repository-local-telemetry-hook' },
  );
  assert.deepEqual(
    inspectCritiqueLoopTelemetryHookLayer({
      critiqueLoop: { telemetryHook: { command: '   ' } },
    }),
    { status: 'malformed', reason: 'invalid-repository-local-telemetry-hook' },
  );
});

test('inspectCritiqueLoopTelemetryHookLayer fails safe to malformed on an inherited (non-own) command property (#2679)', () => {
  const inherited = Object.create({ command: 'inherited-hook' });
  assert.deepEqual(
    inspectCritiqueLoopTelemetryHookLayer({
      critiqueLoop: { telemetryHook: inherited },
    }),
    { status: 'malformed', reason: 'invalid-repository-local-telemetry-hook' },
  );
});

test('resolveEffectiveCritiqueLoopTelemetryHook prefers a local object over a global object (#2679)', () => {
  const result = resolveEffectiveCritiqueLoopTelemetryHook({
    localConfig: {
      critiqueLoop: { telemetryHook: { command: 'local-hook' } },
    },
    globalConfig: {
      critiqueLoop: { telemetryHook: { command: 'global-hook' } },
    },
  });
  assert.deepEqual(result, {
    status: 'local',
    source: 'repository-local',
    hook: { command: 'local-hook' },
  });
});

test('resolveEffectiveCritiqueLoopTelemetryHook honors local JSON null over a valid global object (#2679)', () => {
  const result = resolveEffectiveCritiqueLoopTelemetryHook({
    localConfig: { critiqueLoop: { telemetryHook: null } },
    globalConfig: {
      critiqueLoop: { telemetryHook: { command: 'global-hook' } },
    },
  });
  assert.deepEqual(result, {
    status: 'disabled',
    source: 'repository-local',
  });
});

test('resolveEffectiveCritiqueLoopTelemetryHook inherits a global object when local is absent (#2679)', () => {
  const result = resolveEffectiveCritiqueLoopTelemetryHook({
    localConfig: {},
    globalConfig: {
      mergePolicy: 'must-not-leak',
      critiqueLoop: { telemetryHook: { command: 'global-hook' } },
    },
  });
  assert.deepEqual(result, {
    status: 'global',
    source: 'user-global',
    hook: { command: 'global-hook' },
  });
});

test('resolveEffectiveCritiqueLoopTelemetryHook fails closed on a malformed local hook (#2679)', () => {
  const result = resolveEffectiveCritiqueLoopTelemetryHook({
    localConfig: {
      critiqueLoop: { telemetryHook: { command: 'local-hook', bogus: 1 } },
    },
    globalConfig: {
      critiqueLoop: { telemetryHook: { command: 'global-hook' } },
    },
  });
  assert.deepEqual(result, {
    status: 'local-malformed',
    source: 'repository-local',
    reason: 'invalid-repository-local-telemetry-hook',
  });
});

test('resolveEffectiveCritiqueLoopTelemetryHook fails closed on a non-object local critiqueLoop (#2679)', () => {
  const result = resolveEffectiveCritiqueLoopTelemetryHook({
    localConfig: { critiqueLoop: 'not-an-object' },
    globalConfig: {
      critiqueLoop: { telemetryHook: { command: 'global-hook' } },
    },
  });
  assert.deepEqual(result, {
    status: 'local-malformed',
    source: 'repository-local',
    reason: 'invalid-repository-local-telemetry-hook',
  });
});

test('resolveEffectiveCritiqueLoopTelemetryHook treats a malformed global fragment as absent (#2679)', () => {
  const result = resolveEffectiveCritiqueLoopTelemetryHook({
    localConfig: {},
    globalConfig: {
      critiqueLoop: { telemetryHook: { command: 'global-hook', bogus: 1 } },
    },
  });
  assert.deepEqual(result, { status: 'none', source: 'none' });
});

test('resolveEffectiveCritiqueLoopTelemetryHook returns none when both layers are absent (#2679)', () => {
  assert.deepEqual(
    resolveEffectiveCritiqueLoopTelemetryHook({ localConfig: {} }),
    { status: 'none', source: 'none' },
  );
});

test('selectDesyncedIndex returns 0 for empty, singleton, or invalid bands', () => {
  assert.equal(selectDesyncedIndex('any-token', 0), 0);
  assert.equal(selectDesyncedIndex('any-token', 1), 0);
  assert.equal(selectDesyncedIndex('any-token', -3), 0);
  assert.equal(selectDesyncedIndex('any-token', 2.5), 0);
  assert.equal(selectDesyncedIndex('any-token', 'x'), 0);
});

test('selectDesyncedIndex returns 0 for a non-string or empty token', () => {
  assert.equal(selectDesyncedIndex('', 4), 0);
  assert.equal(selectDesyncedIndex(null, 4), 0);
  assert.equal(selectDesyncedIndex(undefined, 4), 0);
  assert.equal(selectDesyncedIndex(42, 4), 0);
});

test('selectDesyncedIndex is deterministic and stays within the band', () => {
  const bandSize = 5;
  // Same token always maps to the same index.
  assert.equal(
    selectDesyncedIndex('claude-82e2247e', bandSize),
    selectDesyncedIndex('claude-82e2247e', bandSize),
  );
  // Every result is a valid in-band index.
  for (const token of ['a', 'session-1', 'claude-5bee6c1b', 'zzz', '0xdead']) {
    const index = selectDesyncedIndex(token, bandSize);
    assert.ok(
      Number.isInteger(index) && index >= 0 && index < bandSize,
      `index ${index} out of band for ${token}`,
    );
  }
});

test('selectDesyncedIndex spreads distinct session tokens across the band', () => {
  const bandSize = 4;
  // A spread of distinct tokens should not all collapse to a single index;
  // distinct sessions must be able to land on different band offsets.
  const tokens = Array.from({ length: 24 }, (_, i) => `session-token-${i}`);
  const indices = new Set(tokens.map((t) => selectDesyncedIndex(t, bandSize)));
  assert.ok(
    indices.size > 1,
    `expected distinct tokens to spread across the band, got ${[...indices]}`,
  );
});

// Locks the A4 Step 2 helper-unavailable worked example in both
// idd-template/.github/instructions/idd-discover.instructions.md and
// .github/instructions/idd-discover.instructions.md. A later hash
// change must update that prose in both structure-pair copies.
test('selectDesyncedIndex matches the discover-instruction worked example', () => {
  assert.equal(selectDesyncedIndex('copilot-8122ca35', 3), 1);
});

// #1449: clone() swapped from JSON.parse(JSON.stringify(value)) to
// structuredClone(value). Two-level coverage — a direct clone() assertion
// showing structuredClone preserves an undefined-valued key would only
// prove clone's *isolated* behavior changed, not that callers are
// unaffected. The caller-level test below is the actual proof: the only
// production path that reaches clone(POLICY_DEFAULTS) is
// normalizePolicyConfig's invalid-input branch, and POLICY_DEFAULTS itself
// has no undefined/Date/Map/function property anywhere, so that path's
// observed output is unchanged.
test('normalizePolicyConfig falls back to a structural copy of POLICY_DEFAULTS on invalid input', () => {
  // typeof null === 'object', so null hits the same `clone(POLICY_DEFAULTS)`
  // branch as an array or a non-object primitive.
  assert.deepEqual(normalizePolicyConfig(null), POLICY_DEFAULTS);
  assert.deepEqual(normalizePolicyConfig([]), POLICY_DEFAULTS);
  assert.deepEqual(normalizePolicyConfig('bogus'), POLICY_DEFAULTS);
  // Reference inequality is the actual copy-semantics claim in this test's
  // name: deepEqual alone would also pass if clone() were a no-op identity
  // function returning POLICY_DEFAULTS itself (Copilot review, #1463). Each
  // call must also return its own independent object, not the frozen
  // singleton or a shared instance across calls.
  assert.notEqual(normalizePolicyConfig(null), POLICY_DEFAULTS);
  assert.notEqual(normalizePolicyConfig(null), normalizePolicyConfig(null));
});

test('clone() deep-copies independently of the source, including through undefined-valued keys', () => {
  const source: { a: number; b: undefined; nested: { c: unknown } } = {
    a: 1,
    b: undefined,
    nested: { c: 2 },
  };
  const copy = clone(source);

  // Deep independence is the property every real caller relies on
  // (parsePositiveIntegerArray / parseCheckSelectors hand the clone back
  // to callers who may mutate it): mutating the clone must never reach
  // the source.
  (copy.nested as { c: unknown }).c = 'mutated';
  assert.equal(source.nested.c, 2);

  // structuredClone preserves an undefined-valued key where the old
  // JSON.parse(JSON.stringify(...)) round-trip silently dropped it — this
  // is a genuine, intentional behavior change of clone() in isolation.
  // No real call site is affected: every production call clones either
  // POLICY_DEFAULTS or one of its own frozen sub-arrays, none of which
  // ever contains an undefined-valued key (see the clone() doc comment).
  assert.equal('b' in copy, true);
  assert.equal(copy.b, undefined);
});

test('inspectDevelopmentBranch distinguishes absent, configured, and invalid (#2271)', () => {
  assert.deepEqual(inspectDevelopmentBranch({}), { status: 'absent' });
  assert.deepEqual(inspectDevelopmentBranch(null), { status: 'absent' });
  assert.deepEqual(inspectDevelopmentBranch('not-an-object'), {
    status: 'absent',
  });
  assert.deepEqual(inspectDevelopmentBranch({ developmentBranch: 'develop' }), {
    status: 'configured',
    branch: 'develop',
  });
  assert.deepEqual(
    inspectDevelopmentBranch({ developmentBranch: 'release/2.0' }),
    { status: 'configured', branch: 'release/2.0' },
  );
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: '' }).status,
    'invalid',
  );
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: '  ' }).status,
    'invalid',
  );
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: 'my branch' }).status,
    'invalid',
  );
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: 'refs/heads/main' }).status,
    'invalid',
  );
  // #2273: a value containing shell metacharacters is a valid,
  // non-whitespace string that would otherwise pass -- reject it so every
  // unquoted `{development-branch}` shell substitution stays safe.
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: 'release/$next' }).status,
    'invalid',
  );
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: 'release;stable' }).status,
    'invalid',
  );
  // #2273 review: a leading "-" would be parsed as an option rather than a
  // positional argument in an unquoted `git fetch origin
  // {development-branch}`/`git switch {development-branch}` substitution.
  // Mid-string and trailing hyphens (ordinary hyphenated branch names)
  // remain valid.
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: '-q' }).status,
    'invalid',
  );
  assert.deepEqual(
    inspectDevelopmentBranch({ developmentBranch: 'release-2.0' }),
    { status: 'configured', branch: 'release-2.0' },
  );
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: 42 }).status,
    'invalid',
  );
  assert.equal(
    inspectDevelopmentBranch({ developmentBranch: null }).status,
    'invalid',
  );
});

test('normalizePolicyConfig omits developmentBranch when absent or invalid, includes it verbatim when configured (#2271)', () => {
  assert.equal('developmentBranch' in normalizePolicyConfig({}), false);
  assert.equal(
    'developmentBranch' in
      normalizePolicyConfig({ developmentBranch: 'refs/heads/main' }),
    false,
  );
  assert.equal(
    'developmentBranch' in normalizePolicyConfig({ developmentBranch: '' }),
    false,
  );
  assert.equal(
    normalizePolicyConfig({ developmentBranch: 'develop' }).developmentBranch,
    'develop',
  );
});

test('resolveEffectiveDevelopmentBranch: a configured value wins outright, live default branch ignored (#2272)', () => {
  assert.deepEqual(
    resolveEffectiveDevelopmentBranch({ developmentBranch: 'develop' }, 'main'),
    { status: 'configured', branch: 'develop' },
  );
  // Even a null/unread live default branch never affects a configured value.
  assert.deepEqual(
    resolveEffectiveDevelopmentBranch({ developmentBranch: 'develop' }, null),
    { status: 'configured', branch: 'develop' },
  );
});

test('resolveEffectiveDevelopmentBranch: an absent policy falls back to the live default branch (#2272)', () => {
  assert.deepEqual(resolveEffectiveDevelopmentBranch({}, 'main'), {
    status: 'default',
    branch: 'main',
  });
  assert.deepEqual(resolveEffectiveDevelopmentBranch(null, 'trunk'), {
    status: 'default',
    branch: 'trunk',
  });
});

test('resolveEffectiveDevelopmentBranch: an absent policy with an unread live default branch is unavailable, not silently absent (#2272)', () => {
  assert.deepEqual(resolveEffectiveDevelopmentBranch({}, null), {
    status: 'unavailable',
  });
  assert.deepEqual(resolveEffectiveDevelopmentBranch({}, ''), {
    status: 'unavailable',
  });
});

test('resolveEffectiveDevelopmentBranch: an invalid policy fails closed regardless of a live default branch (#2272)', () => {
  assert.deepEqual(
    resolveEffectiveDevelopmentBranch(
      { developmentBranch: 'refs/heads/main' },
      'main',
    ),
    {
      status: 'invalid',
      reason: 'developmentBranch must be a branch name, not a refs/heads/ ref',
    },
  );
  // Even a fully-readable live default branch must not paper over a
  // present-but-broken policy value -- that would silently ignore an
  // operator's malformed configuration instead of surfacing it.
  assert.equal(
    resolveEffectiveDevelopmentBranch({ developmentBranch: '' }, 'main').status,
    'invalid',
  );
});

test('inspectProvider distinguishes absent, configured, and invalid (#2265)', () => {
  assert.deepEqual(inspectProvider({}), { status: 'absent' });
  assert.deepEqual(inspectProvider(null), { status: 'absent' });
  assert.deepEqual(inspectProvider('not-an-object'), { status: 'absent' });
  assert.deepEqual(inspectProvider({ provider: 'github' }), {
    status: 'configured',
    provider: 'github',
  });
  assert.deepEqual(inspectProvider({ provider: 'gitlab' }), {
    status: 'configured',
    provider: 'gitlab',
  });
  assert.deepEqual(inspectProvider({ provider: 'bitbucket' }), {
    status: 'configured',
    provider: 'bitbucket',
  });
  assert.equal(inspectProvider({ provider: 'svn' }).status, 'invalid');
  assert.equal(inspectProvider({ provider: '' }).status, 'invalid');
  assert.equal(inspectProvider({ provider: 'GitHub' }).status, 'invalid');
  assert.equal(inspectProvider({ provider: 42 }).status, 'invalid');
  assert.equal(inspectProvider({ provider: null }).status, 'invalid');
});

test('resolveEffectiveProvider: absent resolves to the default GitHub provider, same as today (#2265 AC3)', () => {
  assert.equal(DEFAULT_PROVIDER, 'github');
  assert.deepEqual(resolveEffectiveProvider({}), {
    status: 'default',
    provider: 'github',
  });
  assert.deepEqual(resolveEffectiveProvider(null), {
    status: 'default',
    provider: 'github',
  });
});

test('resolveEffectiveProvider: each supported provider identifier resolves configured (#2265 AC4)', () => {
  assert.deepEqual(resolveEffectiveProvider({ provider: 'github' }), {
    status: 'configured',
    provider: 'github',
  });
  assert.deepEqual(resolveEffectiveProvider({ provider: 'gitlab' }), {
    status: 'configured',
    provider: 'gitlab',
  });
  assert.deepEqual(resolveEffectiveProvider({ provider: 'bitbucket' }), {
    status: 'configured',
    provider: 'bitbucket',
  });
});

test('resolveEffectiveProvider: an unknown provider value fails closed, never silently falls back to the default (#2265 AC3)', () => {
  assert.deepEqual(resolveEffectiveProvider({ provider: 'svn' }), {
    status: 'invalid',
    reason: 'provider must be one of github, gitlab, bitbucket',
  });
  assert.equal(
    resolveEffectiveProvider({ provider: 'GitHub' }).status,
    'invalid',
  );
  assert.equal(resolveEffectiveProvider({ provider: 42 }).status, 'invalid');
});

test('providerHealth defaults to minCorroboratingPrs 2 and samplingWindow PT24H when unconfigured (#2319)', () => {
  assert.equal(POLICY_DEFAULTS.providerHealth.minCorroboratingPrs, 2);
  assert.equal(POLICY_DEFAULTS.providerHealth.samplingWindow, 'PT24H');
  assert.deepEqual(normalizePolicyConfig({}).providerHealth, {
    minCorroboratingPrs: 2,
    samplingWindow: 'PT24H',
  });
});

test('providerHealth accepts a configured minCorroboratingPrs and samplingWindow override (#2319)', () => {
  assert.deepEqual(
    normalizePolicyConfig({
      providerHealth: { minCorroboratingPrs: 5, samplingWindow: 'PT6H' },
    }).providerHealth,
    { minCorroboratingPrs: 5, samplingWindow: 'PT6H' },
  );
});

test('providerHealth.minCorroboratingPrs rejects an invalid value deterministically, falling back to the default (#2319)', () => {
  for (const invalid of [0, 1, -1, 1.5, '2', null, [2]]) {
    assert.equal(
      normalizePolicyConfig({
        providerHealth: { minCorroboratingPrs: invalid },
      }).providerHealth.minCorroboratingPrs,
      2,
      `expected minCorroboratingPrs ${JSON.stringify(invalid)} to fail safe to the default`,
    );
  }
});

test('providerHealth.samplingWindow rejects an invalid duration deterministically, falling back to the default (#2319)', () => {
  for (const invalid of ['not-a-duration', 'P0D', 42, null]) {
    assert.equal(
      normalizePolicyConfig({ providerHealth: { samplingWindow: invalid } })
        .providerHealth.samplingWindow,
      'PT24H',
      `expected samplingWindow ${JSON.stringify(invalid)} to fail safe to the default`,
    );
  }
});

test('issueAuthoring.adversarialReview.waitCeiling defaults to PT20M and ignores critiqueLoop (#3599)', () => {
  assert.equal(
    POLICY_DEFAULTS.issueAuthoring.adversarialReview.waitCeiling,
    'PT20M',
  );
  assert.equal(
    Object.hasOwn(POLICY_DEFAULTS.issueAuthoring.adversarialReview, 'delegate'),
    false,
  );
  assert.equal(
    normalizePolicyConfig({
      critiqueLoop: { subagentWaitCeiling: 'PT45M' },
    }).issueAuthoring.adversarialReview.waitCeiling,
    'PT20M',
  );
  assert.equal(
    resolveIssueAuthoringAdversarialWaitCeiling({
      critiqueLoop: { subagentWaitCeiling: 'PT45M' },
      issueAuthoring: { adversarialReview: { waitCeiling: 'PT5M' } },
    }),
    'PT5M',
  );
});

test('issueAuthoring.adversarialReview.waitCeiling falls back to PT20M for an invalid duration (#3599)', () => {
  for (const invalid of ['not-a-duration', 'PT0S', 'P0D', 42, null]) {
    assert.equal(
      resolveIssueAuthoringAdversarialWaitCeiling({
        issueAuthoring: { adversarialReview: { waitCeiling: invalid } },
      }),
      'PT20M',
      `expected waitCeiling ${JSON.stringify(invalid)} to fail safe to PT20M`,
    );
  }
  assert.equal(
    resolveIssueAuthoringAdversarialWaitCeiling({
      issueAuthoring: { adversarialReview: 'not-an-object' },
    }),
    'PT20M',
  );
});

test('normalizePolicyConfig keeps a parsed issue-authoring delegate and omits it when absent (#3599)', () => {
  assert.equal(
    Object.hasOwn(
      normalizePolicyConfig({}).issueAuthoring.adversarialReview,
      'delegate',
    ),
    false,
  );
  assert.deepEqual(
    normalizePolicyConfig({
      issueAuthoring: {
        adversarialReview: {
          waitCeiling: 'PT5M',
          delegate: { command: 'draft-review', mode: 'combined' },
        },
      },
    }).issueAuthoring.adversarialReview,
    {
      waitCeiling: 'PT5M',
      delegate: { command: 'draft-review', mode: 'combined' },
    },
  );
  assert.equal(
    Object.hasOwn(
      normalizePolicyConfig({
        issueAuthoring: { adversarialReview: { delegate: null } },
      }).issueAuthoring.adversarialReview,
      'delegate',
    ),
    false,
  );
});

test('normalizePolicyConfig fail-safes an invalid issue-authoring mode and ignores a sibling typo (#3599)', () => {
  assert.deepEqual(
    normalizePolicyConfig({
      issueAuthoring: {
        adversarialReview: {
          delegate: { command: 'draft-review', mode: 'always' },
          typo: true,
        },
      },
    }).issueAuthoring.adversarialReview.delegate,
    { command: 'draft-review', mode: 'fallback' },
  );
  assert.deepEqual(
    normalizePolicyConfig({
      issueAuthoring: {
        adversarialReview: {
          delegate: { command: 'draft-review', mode: 'on-success' },
          typo: true,
        },
      },
    }).issueAuthoring.adversarialReview.delegate,
    { command: 'draft-review', mode: 'on-success' },
  );
});

test('inspectIssueAuthoringDelegateLayer distinguishes absent, disabled, configured, and malformed (#3599)', () => {
  assert.deepEqual(inspectIssueAuthoringDelegateLayer({}), {
    status: 'absent',
  });
  assert.deepEqual(
    inspectIssueAuthoringDelegateLayer({
      issueAuthoring: { adversarialReview: { waitCeiling: 'PT5M' } },
    }),
    { status: 'absent' },
  );
  assert.deepEqual(
    inspectIssueAuthoringDelegateLayer({
      issueAuthoring: { adversarialReview: { delegate: null } },
    }),
    { status: 'disabled' },
  );
  assert.deepEqual(
    inspectIssueAuthoringDelegateLayer({
      issueAuthoring: {
        adversarialReview: { delegate: { command: 'draft-review' } },
      },
    }),
    {
      status: 'configured',
      delegate: { command: 'draft-review', mode: 'fallback' },
    },
  );
  assert.deepEqual(
    inspectIssueAuthoringDelegateLayer({
      issueAuthoring: {
        adversarialReview: {
          delegate: { command: 'draft-review', mode: 'always' },
        },
      },
    }),
    { status: 'malformed', reason: 'invalid-repository-local-delegate' },
  );
  assert.deepEqual(
    inspectIssueAuthoringDelegateLayer({
      issueAuthoring: {
        adversarialReview: {
          delegate: { command: 'draft-review' },
          extra: true,
        },
      },
    }),
    { status: 'malformed', reason: 'invalid-repository-local-delegate' },
  );
  assert.deepEqual(
    inspectIssueAuthoringDelegateLayer({ issueAuthoring: 'not-an-object' }),
    { status: 'malformed', reason: 'invalid-repository-local-delegate' },
  );
  assert.deepEqual(
    inspectIssueAuthoringDelegateLayer({
      issueAuthoring: { adversarialReview: 'not-an-object' },
    }),
    { status: 'malformed', reason: 'invalid-repository-local-delegate' },
  );
});

test('resolveEffectiveIssueAuthoringDelegate does not read critiqueLoop.delegate (#3599)', () => {
  assert.deepEqual(
    resolveEffectiveIssueAuthoringDelegate({
      localConfig: {
        critiqueLoop: { delegate: { command: 'must-not-leak' } },
        issueAuthoring: {
          adversarialReview: {
            delegate: { command: 'local-review', mode: 'combined' },
          },
        },
      },
      globalConfig: {
        issueAuthoring: {
          adversarialReview: { delegate: { command: 'global-review' } },
        },
      },
    }),
    {
      status: 'local',
      source: 'repository-local',
      delegate: { command: 'local-review', mode: 'combined' },
    },
  );
  assert.deepEqual(
    resolveEffectiveIssueAuthoringDelegate({
      localConfig: {
        issueAuthoring: { adversarialReview: { delegate: null } },
      },
      globalConfig: {
        critiqueLoop: { delegate: { command: 'must-not-leak' } },
        issueAuthoring: {
          adversarialReview: { delegate: { command: 'global-review' } },
        },
      },
    }),
    { status: 'disabled', source: 'repository-local' },
  );
  assert.deepEqual(
    resolveEffectiveIssueAuthoringDelegate({
      localConfig: {
        issueAuthoring: {
          adversarialReview: {
            delegate: { command: 'local-review', mode: 'always' },
          },
        },
      },
      globalConfig: {
        issueAuthoring: {
          adversarialReview: { delegate: { command: 'global-review' } },
        },
      },
    }),
    {
      status: 'local-malformed',
      source: 'repository-local',
      reason: 'invalid-repository-local-delegate',
    },
  );
  assert.deepEqual(
    resolveEffectiveIssueAuthoringDelegate({
      localConfig: {},
      globalConfig: {
        critiqueLoop: {
          delegate: { command: 'must-not-leak' },
          subagentWaitCeiling: 'PT45M',
        },
        issueAuthoring: {
          adversarialReview: {
            waitCeiling: 'PT1H',
            delegate: { command: 'global-review', mode: 'never' },
          },
        },
      },
    }),
    {
      status: 'global',
      source: 'user-global',
      delegate: { command: 'global-review', mode: 'never' },
    },
  );
  assert.deepEqual(
    resolveEffectiveIssueAuthoringDelegate({
      localConfig: {},
      globalConfig: {
        issueAuthoring: { adversarialReview: { delegate: null } },
      },
    }),
    { status: 'none', source: 'none' },
  );
  assert.deepEqual(
    resolveEffectiveIssueAuthoringDelegate({
      localConfig: {},
      globalConfig: {
        issueAuthoring: {
          adversarialReview: {
            delegate: { command: 'global-review', bogus: 1 },
          },
        },
      },
    }),
    { status: 'none', source: 'none' },
  );
  assert.deepEqual(
    resolveEffectiveIssueAuthoringDelegate({ localConfig: {} }),
    { status: 'none', source: 'none' },
  );
});

test('githubApi.readCache defaults to disabled, PT5M, 100 MiB, and PT24H (#3587)', () => {
  assert.equal(POLICY_DEFAULTS.githubApi.readCache.enabled, false);
  assert.equal(POLICY_DEFAULTS.githubApi.readCache.maxAge, 'PT5M');
  assert.equal(POLICY_DEFAULTS.githubApi.readCache.maxBytes, 104857600);
  assert.equal(POLICY_DEFAULTS.githubApi.readCache.retention, 'PT24H');
  assert.equal(
    Object.hasOwn(POLICY_DEFAULTS.githubApi.readCache, 'directory'),
    false,
  );
  assert.deepEqual(normalizePolicyConfig({}).githubApi.readCache, {
    enabled: false,
    maxAge: 'PT5M',
    maxBytes: 104857600,
    retention: 'PT24H',
  });
});

test('githubApi.readCache opts in only for literal true and ignores invalid values (#3587)', () => {
  assert.equal(
    normalizePolicyConfig({
      githubApi: { readCache: { enabled: 'true' } },
    }).githubApi.readCache.enabled,
    false,
  );
  assert.deepEqual(
    normalizePolicyConfig({
      githubApi: {
        readCache: {
          enabled: true,
          maxAge: 'PT1M',
          maxBytes: 32,
          retention: 'PT2H',
          directory: ' /tmp/idd-cache ',
        },
      },
    }).githubApi.readCache,
    {
      enabled: true,
      maxAge: 'PT1M',
      maxBytes: 32,
      retention: 'PT2H',
      directory: '/tmp/idd-cache',
    },
  );
  for (const invalid of [0, -1, 1.5, 104857601, '10', null]) {
    assert.equal(
      normalizePolicyConfig({
        githubApi: { readCache: { maxBytes: invalid } },
      }).githubApi.readCache.maxBytes,
      104857600,
      `expected maxBytes ${JSON.stringify(invalid)} to fail safe`,
    );
  }
  const invalidDuration = normalizePolicyConfig({
    githubApi: { readCache: { maxAge: 'P0D', retention: 'nope' } },
  }).githubApi.readCache;
  assert.equal(invalidDuration.maxAge, 'PT5M');
  assert.equal(invalidDuration.retention, 'PT24H');
  assert.equal(
    Object.hasOwn(
      normalizePolicyConfig({
        githubApi: { readCache: { directory: '   ' } },
      }).githubApi.readCache,
      'directory',
    ),
    false,
  );
});

test('githubApi.loadControl defaults to disabled, serial, and PT30S (#3586)', () => {
  assert.equal(POLICY_DEFAULTS.githubApi.loadControl.enabled, false);
  assert.equal(POLICY_DEFAULTS.githubApi.loadControl.maxConcurrent, 1);
  assert.equal(POLICY_DEFAULTS.githubApi.loadControl.maxWait, 'PT30S');
  assert.deepEqual(normalizePolicyConfig({}).githubApi.loadControl, {
    enabled: false,
    maxConcurrent: 1,
    maxWait: 'PT30S',
  });
  assert.deepEqual(normalizePolicyConfig(null).githubApi.loadControl, {
    enabled: false,
    maxConcurrent: 1,
    maxWait: 'PT30S',
  });
});

test('githubApi.loadControl opts in only for literal true and validates its bounds (#3586)', () => {
  assert.equal(
    normalizePolicyConfig({
      githubApi: { loadControl: { enabled: 'true' } },
    }).githubApi.loadControl.enabled,
    false,
  );
  assert.deepEqual(
    normalizePolicyConfig({
      githubApi: {
        loadControl: { enabled: true, maxConcurrent: 3, maxWait: 'PT2M' },
      },
    }).githubApi.loadControl,
    { enabled: true, maxConcurrent: 3, maxWait: 'PT2M' },
  );
  assert.equal(
    normalizePolicyConfig({
      githubApi: { loadControl: { maxConcurrent: 8 } },
    }).githubApi.loadControl.maxConcurrent,
    8,
  );
  for (const invalid of [0, -1, 1.5, 9, 1000, '2', null, Number.NaN]) {
    assert.equal(
      normalizePolicyConfig({
        githubApi: { loadControl: { maxConcurrent: invalid } },
      }).githubApi.loadControl.maxConcurrent,
      1,
      `expected maxConcurrent ${JSON.stringify(invalid)} to fall back to serial`,
    );
  }
  for (const invalid of ['P0D', 'nope', 'PT11M', 'P1D', 30, null]) {
    assert.equal(
      normalizePolicyConfig({
        githubApi: { loadControl: { maxWait: invalid } },
      }).githubApi.loadControl.maxWait,
      'PT30S',
      `expected maxWait ${JSON.stringify(invalid)} to fall back`,
    );
  }
  assert.equal(
    normalizePolicyConfig({
      githubApi: { loadControl: { maxWait: 'PT10M' } },
    }).githubApi.loadControl.maxWait,
    'PT10M',
  );
});

test('localExec.admission defaults on with the #4427 values when omitted', () => {
  const defaults = {
    enabled: true,
    maxConcurrent: 1,
    maxWait: 'PT2H',
    backend: 'flock',
    pueueGroup: 'idd-validate',
  };
  assert.deepEqual(POLICY_DEFAULTS.localExec.admission, defaults);
  assert.deepEqual(normalizePolicyConfig({}).localExec.admission, defaults);
  assert.deepEqual(normalizePolicyConfig(null).localExec.admission, defaults);
  assert.equal(
    Object.hasOwn(normalizePolicyConfig({}).localExec.admission, 'testCommand'),
    false,
  );
});

test('localExec.admission turns off only for a literal false (#4427)', () => {
  assert.equal(
    normalizePolicyConfig({
      localExec: { admission: { enabled: false } },
    }).localExec.admission.enabled,
    false,
  );
  assert.equal(
    normalizePolicyConfig({
      localExec: { admission: { enabled: true } },
    }).localExec.admission.enabled,
    true,
  );
  for (const notFalse of ['false', 0, null]) {
    assert.equal(
      normalizePolicyConfig({
        localExec: { admission: { enabled: notFalse } },
      }).localExec.admission.enabled,
      true,
      `expected enabled ${JSON.stringify(notFalse)} to keep admission on`,
    );
  }
});

test('localExec.admission bounds maxConcurrent to 1..8 and falls back to 1 (#4427)', () => {
  for (const kept of [1, 8]) {
    assert.equal(
      normalizePolicyConfig({
        localExec: { admission: { maxConcurrent: kept } },
      }).localExec.admission.maxConcurrent,
      kept,
    );
  }
  for (const invalid of [0, 9, 1.5, -1, '2', null, Number.NaN]) {
    assert.equal(
      normalizePolicyConfig({
        localExec: { admission: { maxConcurrent: invalid } },
      }).localExec.admission.maxConcurrent,
      1,
      `expected maxConcurrent ${JSON.stringify(invalid)} to normalize to 1`,
    );
  }
});

test('localExec.admission keeps maxWait up to PT6H and falls back to PT2H (#4427)', () => {
  const wait = (value: unknown) =>
    normalizePolicyConfig({
      localExec: { admission: { maxWait: value } },
    }).localExec.admission.maxWait;
  assert.equal(wait('PT6H'), 'PT6H');
  assert.equal(wait('PT5H30M'), 'PT5H30M');
  assert.equal(wait('PT6H1S'), 'PT2H');
  assert.equal(wait('P1D'), 'PT2H');
  assert.equal(wait('nope'), 'PT2H');
  assert.equal(wait('P0D'), 'PT2H');
  assert.equal(wait(30), 'PT2H');
});

test('localExec.admission takes backend, pueueGroup, and testCommand only when valid (#4427)', () => {
  const admission = normalizePolicyConfig({
    localExec: {
      admission: {
        backend: 'pueue',
        pueueGroup: '  ',
        testCommand: '  pnpm run test:scripts  ',
      },
    },
  }).localExec.admission;
  assert.equal(admission.backend, 'pueue');
  assert.equal(admission.pueueGroup, 'idd-validate');
  assert.equal(admission.testCommand, 'pnpm run test:scripts');
  assert.equal(
    normalizePolicyConfig({
      localExec: { admission: { backend: 'docker' } },
    }).localExec.admission.backend,
    'flock',
  );
  // The parser keeps flock with a cap above 1 as written; the helper rejects it.
  assert.deepEqual(
    normalizePolicyConfig({
      localExec: { admission: { backend: 'flock', maxConcurrent: 2 } },
    }).localExec.admission,
    {
      enabled: true,
      maxConcurrent: 2,
      maxWait: 'PT2H',
      backend: 'flock',
      pueueGroup: 'idd-validate',
    },
  );
});

test('resolveDurableRecordTargets resolves the same-repository journal number (#4115)', () => {
  assert.deepEqual(
    resolveDurableRecordTargets({
      journalReference: 'kurone-kito/idd-skill#2674',
      providerOutageTarget: 158,
      currentRepo: 'kurone-kito/idd-skill',
    }),
    { providerOutageTarget: 158, authoringJournalTarget: 2674 },
  );
});

test('resolveDurableRecordTargets matches owner and repo case-insensitively (#4115)', () => {
  const targets = resolveDurableRecordTargets({
    journalReference: 'Kurone-Kito/IDD-Skill#7',
    providerOutageTarget: null,
    currentRepo: 'kurone-kito/idd-skill',
  });
  assert.equal(targets.authoringJournalTarget, 7);
});

test('resolveDurableRecordTargets ignores a journal in another repository (#4115)', () => {
  const current = 'kurone-kito/idd-skill';
  for (const journalReference of [
    'kurone-kito/setup.ubuntu#163',
    'other-owner/idd-skill#163',
  ]) {
    const targets = resolveDurableRecordTargets({
      journalReference,
      providerOutageTarget: null,
      currentRepo: current,
    });
    assert.equal(targets.authoringJournalTarget, null, journalReference);
  }
});

test('resolveDurableRecordTargets yields no journal for malformed or absent values (#4115)', () => {
  const malformed = [
    undefined,
    null,
    '',
    'not-a-ref',
    'kurone-kito/idd-skill#0',
    'kurone-kito/idd-skill#0042',
    'kurone-kito/idd-skill#2674 ',
    'kurone-kito/idd-skill#2674\n',
    'kurone-kito/idd-skill#9007199254740993',
    'kurone-kito/idd-skill#99999999999999999999',
    2674,
    {},
  ];
  for (const journalReference of malformed) {
    const targets = resolveDurableRecordTargets({
      journalReference,
      providerOutageTarget: null,
      currentRepo: 'kurone-kito/idd-skill',
    });
    assert.equal(
      targets.authoringJournalTarget,
      null,
      String(journalReference),
    );
  }
});

test('resolveDurableRecordTargets yields no journal without a current repository (#4115)', () => {
  const targets = resolveDurableRecordTargets({
    journalReference: 'kurone-kito/idd-skill#2674',
    providerOutageTarget: null,
    currentRepo: undefined,
  });
  assert.equal(targets.authoringJournalTarget, null);
});

test('resolveDurableRecordTargets passes only a positive integer outage target (#4115)', () => {
  for (const providerOutageTarget of [0, -1, 1.5, '158', NaN, undefined]) {
    const targets = resolveDurableRecordTargets({
      journalReference: null,
      providerOutageTarget,
      currentRepo: 'kurone-kito/idd-skill',
    });
    assert.equal(
      targets.providerOutageTarget,
      null,
      String(providerOutageTarget),
    );
  }
  const kept = resolveDurableRecordTargets({
    journalReference: null,
    providerOutageTarget: 158,
    currentRepo: 'kurone-kito/idd-skill',
  });
  assert.equal(kept.providerOutageTarget, 158);
});

test('AUTHORING_JOURNAL_REFERENCE_PATTERN keeps the policy schema grammar (#4115)', () => {
  const schemaPath = fileURLToPath(
    new URL('../schemas/policy.schema.json', import.meta.url),
  );
  const schema = JSON.parse(readFileSync(schemaPath, 'utf8')) as {
    properties: {
      issueAuthoring: { properties: { journalIssue: { pattern: string } } };
    };
  };
  // Capture groups exist only for parsing; dropping them and comparing the
  // rest keeps this pattern pinned to the schema's own grammar.
  const grammar = AUTHORING_JOURNAL_REFERENCE_PATTERN.source
    .replaceAll('\\/', '/')
    .replaceAll('(', '')
    .replaceAll(')', '');
  assert.equal(
    grammar,
    schema.properties.issueAuthoring.properties.journalIssue.pattern,
  );
});

test('decideUrgencyDefer applies the review-count cap before the matrix (#4750)', () => {
  const base = {
    mode: 'severity-tiered' as const,
    path: 'A' as const,
    e4Severity: 'high' as const,
    copilotLabel: null,
    urgency: 'high' as const,
    scopeFence: false,
    protectedAuthority: false,
    awaitingMaintainerDecision: false,
    acceptedMidFix: false,
    adoptNow: false,
  };
  // The matrix alone keeps a high-tier, high-urgency finding at step 0.
  assert.deepEqual(decideUrgencyDefer({ ...base, relaxStep: 0 }), {
    defer: false,
    eligibility: 'high',
    blockedBy: 'matrix',
  });
  // With the cap reached every non-safety finding defers, whatever the step.
  assert.deepEqual(
    decideUrgencyDefer({ ...base, relaxStep: 0, capReached: true }),
    { defer: true, eligibility: 'high', blockedBy: null },
  );
  assert.deepEqual(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'low',
      urgency: 'very-low',
      adoptNow: true,
      capReached: true,
    }),
    { defer: true, eligibility: 'low', blockedBy: null },
  );
  // The safety class is excepted at every step once the cap is reached.
  assert.deepEqual(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'low',
      urgency: 'medium',
      relaxStep: 0,
      safetyClass: true,
      capReached: true,
    }),
    { defer: false, eligibility: 'low', blockedBy: 'safety-class' },
  );
  // Below the cap, the safety class still defers at step 0 (wave gradient).
  assert.deepEqual(
    decideUrgencyDefer({
      ...base,
      e4Severity: 'low',
      urgency: 'medium',
      relaxStep: 0,
      safetyClass: true,
      capReached: false,
    }),
    { defer: true, eligibility: 'low', blockedBy: null },
  );
  // An unscored urgency still fails toward not deferring.
  assert.deepEqual(
    decideUrgencyDefer({ ...base, urgency: null, capReached: true }),
    { defer: false, eligibility: 'high', blockedBy: 'unknown-urgency' },
  );
  // Existing exclusions keep their block reasons under the cap.
  assert.equal(
    decideUrgencyDefer({
      ...base,
      capReached: true,
      awaitingMaintainerDecision: true,
    }).blockedBy,
    'awaiting-maintainer-decision',
  );
  assert.equal(
    decideUrgencyDefer({ ...base, capReached: true, scopeFence: true })
      .blockedBy,
    'scope-fence',
  );
  assert.equal(
    decideUrgencyDefer({ ...base, capReached: true, protectedAuthority: true })
      .blockedBy,
    'protected-authority',
  );
  assert.equal(
    decideUrgencyDefer({ ...base, capReached: true, acceptedMidFix: true })
      .blockedBy,
    'accepted-mid-fix',
  );
  assert.equal(
    decideUrgencyDefer({ ...base, capReached: true, path: 'B' }).blockedBy,
    'path-b',
  );
  assert.equal(
    decideUrgencyDefer({ ...base, capReached: true, mode: 'off' }).blockedBy,
    'mode-off',
  );
});

test('critiqueLoop.deferAllAfterRounds defaults to 5, reads JSON null as off, and keeps only integers of at least 1 (#4750)', () => {
  assert.equal(POLICY_DEFAULTS.critiqueLoop.deferAllAfterRounds, 5);
  assert.equal(normalizePolicyConfig({}).critiqueLoop.deferAllAfterRounds, 5);
  assert.equal(
    Object.hasOwn(
      normalizePolicyConfig({ critiqueLoop: { deferAllAfterRounds: null } })
        .critiqueLoop,
      'deferAllAfterRounds',
    ),
    false,
    'JSON null leaves the cap off',
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { deferAllAfterRounds: 3 } })
      .critiqueLoop.deferAllAfterRounds,
    3,
  );
  assert.equal(
    normalizePolicyConfig({ critiqueLoop: { deferAllAfterRounds: 1 } })
      .critiqueLoop.deferAllAfterRounds,
    1,
  );
  for (const value of [0, -1, 1.5, '3', null, [3]]) {
    assert.equal(
      Object.hasOwn(
        normalizePolicyConfig({ critiqueLoop: { deferAllAfterRounds: value } })
          .critiqueLoop,
        'deferAllAfterRounds',
      ),
      false,
      `invalid ${JSON.stringify(value)} must leave the cap off`,
    );
  }
});

test('standingApprovals: absent keeps every class disabled (#4886)', () => {
  const normalized = normalizePolicyConfig({});
  assert.deepEqual(normalized.standingApprovals, {
    budgetRaise: { enabled: false, maxRaisePct: 10 },
    split: { enabled: false, maxCandidateFiles: 8 },
    release: { enabled: false, requireChecklistPass: true },
  });
  assert.deepEqual(
    inspectStandingApprovals({}).map((d) => d.status),
    ['absent', 'absent', 'absent'],
  );
});

test('standingApprovals: a class is enabled only by an explicit enabled: true (#4886)', () => {
  const config = {
    standingApprovals: {
      budgetRaise: { maxRaisePct: 5 },
      split: { enabled: true, maxCandidateFiles: 6 },
      release: { enabled: true },
    },
  };
  const normalized = normalizePolicyConfig(config);
  assert.equal(normalized.standingApprovals.budgetRaise.enabled, false);
  assert.equal(normalized.standingApprovals.split.enabled, true);
  assert.equal(normalized.standingApprovals.split.maxCandidateFiles, 6);
  assert.equal(normalized.standingApprovals.release.enabled, true);
  assert.deepEqual(
    inspectStandingApprovals(config).map((d) => d.status),
    ['disabled', 'enabled', 'enabled'],
  );
});

test('standingApprovals: an out-of-range maxRaisePct disables the budget class and is reported (#4886)', () => {
  for (const maxRaisePct of [-1, 11, 2.5, '5']) {
    const config = {
      standingApprovals: { budgetRaise: { enabled: true, maxRaisePct } },
    };
    const normalized = normalizePolicyConfig(config);
    assert.equal(
      normalized.standingApprovals.budgetRaise.enabled,
      false,
      `maxRaisePct ${JSON.stringify(maxRaisePct)}`,
    );
    const diagnostic = inspectStandingApprovals(config)[0];
    assert.equal(diagnostic.status, 'invalid');
    assert.match(diagnostic.reason ?? '', /maxRaisePct/);
    assert.equal(
      normalized.standingApprovals.budgetRaise.maxRaisePct,
      10,
      'an invalid ceiling falls back to the default',
    );
  }
  assert.equal(
    normalizePolicyConfig({
      standingApprovals: { budgetRaise: { enabled: true, maxRaisePct: 0 } },
    }).standingApprovals.budgetRaise.enabled,
    true,
    '0 is a valid ceiling',
  );
});

test('standingApprovals: a non-positive maxCandidateFiles disables the split class and is reported (#4886)', () => {
  for (const maxCandidateFiles of [0, -3, 1.5, null]) {
    const config = {
      standingApprovals: { split: { enabled: true, maxCandidateFiles } },
    };
    assert.equal(
      normalizePolicyConfig(config).standingApprovals.split.enabled,
      false,
      `maxCandidateFiles ${JSON.stringify(maxCandidateFiles)}`,
    );
    const diagnostic = inspectStandingApprovals(config)[1];
    assert.equal(diagnostic.status, 'invalid');
    assert.match(diagnostic.reason ?? '', /maxCandidateFiles/);
    assert.equal(
      normalizePolicyConfig(config).standingApprovals.split.maxCandidateFiles,
      8,
      'an invalid ceiling falls back to the default',
    );
  }
});

test('standingApprovals: requireChecklistPass false disables the release class and is reported (#4886)', () => {
  const config = {
    standingApprovals: {
      release: { enabled: true, requireChecklistPass: false },
    },
  };
  assert.equal(
    normalizePolicyConfig(config).standingApprovals.release.enabled,
    false,
  );
  const diagnostic = inspectStandingApprovals(config)[2];
  assert.equal(diagnostic.status, 'invalid');
  assert.match(diagnostic.reason ?? '', /requireChecklistPass/);
});

test('standingApprovals: a malformed class and an unknown key fail closed (#4886)', () => {
  const notObject = { standingApprovals: { split: true } };
  assert.equal(
    normalizePolicyConfig(notObject).standingApprovals.split.enabled,
    false,
  );
  assert.equal(inspectStandingApprovals(notObject)[1].status, 'invalid');
  const unknownKey = {
    standingApprovals: { release: { enabled: true, extra: 1 } },
  };
  assert.equal(
    normalizePolicyConfig(unknownKey).standingApprovals.release.enabled,
    false,
  );
  assert.equal(inspectStandingApprovals(unknownKey)[2].status, 'invalid');
});

test('standingApprovals: an unknown root key disables every class (#4886)', () => {
  const config = { standingApprovals: { otherClass: { enabled: true } } };
  const normalized = normalizePolicyConfig(config);
  assert.equal(normalized.standingApprovals.budgetRaise.enabled, false);
  assert.equal(normalized.standingApprovals.split.enabled, false);
  assert.equal(normalized.standingApprovals.release.enabled, false);
  const diagnostics = inspectStandingApprovals(config);
  assert.deepEqual(
    diagnostics.map((d) => d.status),
    ['invalid', 'invalid', 'invalid'],
  );
  assert.match(diagnostics[0].reason ?? '', /unknown key otherClass/);
});

// #4956: the auto-decide class switches, caps, and confirmation label.
const autoDecideVerdicts = (config: unknown) =>
  Object.fromEntries(inspectAutoDecide(config).map((d) => [d.class, d]));

const everyAutoDecideClass = (
  verdict: string,
  extra: Record<string, unknown> = {},
) =>
  Object.fromEntries(
    AUTO_DECIDE_CLASSES.map((cls) => [cls, { class: cls, verdict, ...extra }]),
  );

test('autoDecide: absent keeps every class off and the default label (#4956)', () => {
  assert.deepEqual(autoDecideVerdicts({}), everyAutoDecideClass('class-off'));
  assert.deepEqual(normalizePolicyConfig({}).autoDecide, {
    decisionIssue: { enabled: false },
    runtimeQuestion: { enabled: false },
    authoringChoice: { enabled: false },
    worktreeRemnant: { enabled: false, quietWindow: 'PT2H' },
    b1Leftover: { enabled: false },
    maxPendingConfirmations: 10,
    maxDecisionsPerClaim: 3,
    confirmationLabelName: 'status:needs-confirmation',
  });
  assert.deepEqual(
    normalizePolicyConfig({}).autoDecide,
    POLICY_DEFAULTS.autoDecide,
  );
  // The master switch is not read: it neither enables nor breaks a class.
  assert.deepEqual(
    autoDecideVerdicts({ dangerouslyAutoDecide: true }),
    everyAutoDecideClass('class-off'),
  );
});

test('autoDecide: an absent class, an absent enabled, or enabled false is class-off (#4956)', () => {
  const config = {
    autoDecide: {
      runtimeQuestion: {},
      authoringChoice: { enabled: false },
      worktreeRemnant: { quietWindow: 'PT30M' },
    },
  };
  assert.deepEqual(
    autoDecideVerdicts(config),
    everyAutoDecideClass('class-off'),
  );
  const normalized = normalizePolicyConfig(config).autoDecide;
  assert.equal(normalized.worktreeRemnant.enabled, false);
  assert.equal(normalized.worktreeRemnant.quietWindow, 'PT30M');
});

test('autoDecide: enabled true with absent or valid values enables only that class (#4956)', () => {
  const config = {
    autoDecide: {
      decisionIssue: { enabled: true },
      worktreeRemnant: { enabled: true, quietWindow: 'P1DT30M' },
      b1Leftover: { enabled: false },
      maxPendingConfirmations: 100,
      maxDecisionsPerClaim: 1,
      confirmationLabelName: 'auto:confirm',
    },
  };
  const verdicts = autoDecideVerdicts(config);
  assert.equal(verdicts.decisionIssue.verdict, 'enabled');
  assert.equal(verdicts.worktreeRemnant.verdict, 'enabled');
  assert.equal(verdicts.runtimeQuestion.verdict, 'class-off');
  assert.equal(verdicts.authoringChoice.verdict, 'class-off');
  assert.equal(verdicts.b1Leftover.verdict, 'class-off');
  assert.deepEqual(normalizePolicyConfig(config).autoDecide, {
    decisionIssue: { enabled: true },
    runtimeQuestion: { enabled: false },
    authoringChoice: { enabled: false },
    worktreeRemnant: { enabled: true, quietWindow: 'P1DT30M' },
    b1Leftover: { enabled: false },
    maxPendingConfirmations: 100,
    maxDecisionsPerClaim: 1,
    confirmationLabelName: 'auto:confirm',
  });
});

test('autoDecide: a malformed class is malformed with its field, and malformed wins over enabled false (#4956)', () => {
  const cases: [string, unknown, string][] = [
    ['decisionIssue', { enabled: 'true' }, 'autoDecide.decisionIssue.enabled'],
    ['runtimeQuestion', { enabled: 1 }, 'autoDecide.runtimeQuestion.enabled'],
    ['authoringChoice', true, 'autoDecide.authoringChoice'],
    ['b1Leftover', null, 'autoDecide.b1Leftover'],
    ['b1Leftover', [], 'autoDecide.b1Leftover'],
    [
      'b1Leftover',
      { enabled: true, quietWindow: 'PT2H' },
      'autoDecide.b1Leftover.quietWindow',
    ],
    [
      'decisionIssue',
      { enabled: false, extra: 1 },
      'autoDecide.decisionIssue.extra',
    ],
    [
      'worktreeRemnant',
      { enabled: true, other: 'x' },
      'autoDecide.worktreeRemnant.other',
    ],
  ];
  for (const [cls, value, field] of cases) {
    const config = {
      autoDecide: { runtimeQuestion: { enabled: true }, [cls]: value },
    };
    const verdicts = autoDecideVerdicts(config);
    const label = `${cls}: ${JSON.stringify(value)}`;
    assert.equal(verdicts[cls].verdict, 'malformed', label);
    assert.equal(verdicts[cls].field, field, label);
    assert.equal(typeof verdicts[cls].reason, 'string', label);
    const normalized = normalizePolicyConfig(config).autoDecide;
    assert.equal(
      normalized[cls as (typeof AUTO_DECIDE_CLASSES)[number]].enabled,
      false,
      label,
    );
    // Other classes keep their own verdicts.
    if (cls !== 'runtimeQuestion') {
      assert.equal(verdicts.runtimeQuestion.verdict, 'enabled', label);
      assert.equal(normalized.runtimeQuestion.enabled, true, label);
    }
  }
});

test('autoDecide: a non-object root or an unknown root field makes every class malformed (#4956)', () => {
  for (const value of [true, null, [], 'on', 1]) {
    const config = {
      autoDecide: value,
    };
    const verdicts = autoDecideVerdicts(config);
    for (const cls of AUTO_DECIDE_CLASSES) {
      assert.equal(verdicts[cls].verdict, 'malformed', JSON.stringify(value));
      assert.equal(verdicts[cls].field, 'autoDecide', JSON.stringify(value));
      assert.equal(
        normalizePolicyConfig(config).autoDecide[cls].enabled,
        false,
      );
    }
  }
  const unknownRoot = {
    autoDecide: { decisionIssue: { enabled: true }, otherClass: {} },
  };
  const verdicts = autoDecideVerdicts(unknownRoot);
  for (const cls of AUTO_DECIDE_CLASSES) {
    assert.equal(verdicts[cls].verdict, 'malformed');
    assert.equal(verdicts[cls].field, 'autoDecide.otherClass');
  }
  assert.match(verdicts.decisionIssue.reason ?? '', /unknown key otherClass/);
  assert.equal(
    normalizePolicyConfig(unknownRoot).autoDecide.decisionIssue.enabled,
    false,
  );
});

test('autoDecide: a malformed quietWindow makes only worktreeRemnant malformed (#4956)', () => {
  for (const quietWindow of ['PT0H', 'P0D', 'PT0S', '2h', ' PT2H', '', 5]) {
    const config = {
      autoDecide: {
        decisionIssue: { enabled: true },
        worktreeRemnant: { enabled: true, quietWindow },
      },
    };
    const label = JSON.stringify(quietWindow);
    const verdicts = autoDecideVerdicts(config);
    assert.equal(verdicts.worktreeRemnant.verdict, 'malformed', label);
    assert.equal(
      verdicts.worktreeRemnant.field,
      'autoDecide.worktreeRemnant.quietWindow',
      label,
    );
    assert.equal(verdicts.decisionIssue.verdict, 'enabled', label);
    assert.equal(verdicts.b1Leftover.verdict, 'class-off', label);
    const normalized = normalizePolicyConfig(config).autoDecide;
    assert.deepEqual(
      normalized.worktreeRemnant,
      { enabled: false, quietWindow: 'PT2H' },
      label,
    );
    assert.equal(normalized.decisionIssue.enabled, true, label);
  }
});

test('autoDecide: a cap outside its range or a blank label name makes every class malformed (#4956)', () => {
  const cases: [Record<string, unknown>, string][] = [
    [{ maxPendingConfirmations: 0 }, 'autoDecide.maxPendingConfirmations'],
    [{ maxPendingConfirmations: 101 }, 'autoDecide.maxPendingConfirmations'],
    [{ maxPendingConfirmations: 2.5 }, 'autoDecide.maxPendingConfirmations'],
    [{ maxPendingConfirmations: '10' }, 'autoDecide.maxPendingConfirmations'],
    [{ maxPendingConfirmations: null }, 'autoDecide.maxPendingConfirmations'],
    [{ maxDecisionsPerClaim: 0 }, 'autoDecide.maxDecisionsPerClaim'],
    [{ maxDecisionsPerClaim: 21 }, 'autoDecide.maxDecisionsPerClaim'],
    [{ maxDecisionsPerClaim: -3 }, 'autoDecide.maxDecisionsPerClaim'],
    [{ confirmationLabelName: '' }, 'autoDecide.confirmationLabelName'],
    [{ confirmationLabelName: ' \t ' }, 'autoDecide.confirmationLabelName'],
    [{ confirmationLabelName: 7 }, 'autoDecide.confirmationLabelName'],
  ];
  for (const [fields, field] of cases) {
    const config = {
      autoDecide: {
        decisionIssue: { enabled: true },
        worktreeRemnant: { enabled: true, quietWindow: 'PT30M' },
        maxDecisionsPerClaim: 5,
        ...fields,
      },
    };
    const label = JSON.stringify(fields);
    const verdicts = autoDecideVerdicts(config);
    for (const cls of AUTO_DECIDE_CLASSES) {
      assert.equal(verdicts[cls].verdict, 'malformed', label);
      assert.equal(verdicts[cls].field, field, label);
    }
    const normalized = normalizePolicyConfig(config).autoDecide;
    for (const cls of AUTO_DECIDE_CLASSES) {
      assert.equal(normalized[cls].enabled, false, label);
    }
    assert.equal(normalized.maxPendingConfirmations, 10, label);
    assert.equal(normalized.maxDecisionsPerClaim, 3, label);
    assert.equal(normalized.worktreeRemnant.quietWindow, 'PT2H', label);
  }
});

test('autoDecide: a malformed value is malformed and normalizes to its default with no class enabled (#4990)', () => {
  const defaults = {
    decisionIssue: { enabled: false },
    runtimeQuestion: { enabled: false },
    authoringChoice: { enabled: false },
    worktreeRemnant: { enabled: false, quietWindow: 'PT2H' },
    b1Leftover: { enabled: false },
    maxPendingConfirmations: 10,
    maxDecisionsPerClaim: 3,
    confirmationLabelName: 'status:needs-confirmation',
  };
  const quietWindowCases: Record<string, unknown>[] = [
    { worktreeRemnant: { enabled: false, quietWindow: 'PT0S' } },
    { worktreeRemnant: { quietWindow: 'PT0S' } },
  ];
  for (const autoDecide of quietWindowCases) {
    const config = { autoDecide };
    const label = JSON.stringify(autoDecide);
    assert.deepEqual(
      autoDecideVerdicts(config),
      {
        ...everyAutoDecideClass('class-off'),
        worktreeRemnant: {
          class: 'worktreeRemnant',
          verdict: 'malformed',
          field: 'autoDecide.worktreeRemnant.quietWindow',
          reason:
            'autoDecide.worktreeRemnant.quietWindow must be a positive ISO 8601 duration',
        },
      },
      label,
    );
    assert.deepEqual(normalizePolicyConfig(config).autoDecide, defaults, label);
  }
  const rootCases: [Record<string, unknown>, string][] = [
    [{ maxPendingConfirmations: 0 }, 'autoDecide.maxPendingConfirmations'],
    [
      { decisionIssue: { enabled: false }, maxPendingConfirmations: 0 },
      'autoDecide.maxPendingConfirmations',
    ],
    [
      { b1Leftover: { enabled: false }, maxDecisionsPerClaim: 21 },
      'autoDecide.maxDecisionsPerClaim',
    ],
    [
      { authoringChoice: { enabled: false }, confirmationLabelName: '  ' },
      'autoDecide.confirmationLabelName',
    ],
    [
      { runtimeQuestion: { enabled: false }, otherKey: 1 },
      'autoDecide.otherKey',
    ],
  ];
  for (const [autoDecide, field] of rootCases) {
    const config = { autoDecide };
    const label = JSON.stringify(autoDecide);
    const verdicts = autoDecideVerdicts(config);
    for (const cls of AUTO_DECIDE_CLASSES) {
      assert.equal(verdicts[cls].verdict, 'malformed', `${label} ${cls}`);
      assert.equal(verdicts[cls].field, field, `${label} ${cls}`);
    }
    assert.deepEqual(normalizePolicyConfig(config).autoDecide, defaults, label);
  }
});

test('autoDecide: a maxPendingConfirmations of 1 and a maxDecisionsPerClaim of 20 normalize unchanged (#4990)', () => {
  const config = {
    autoDecide: {
      decisionIssue: { enabled: true },
      maxPendingConfirmations: 1,
      maxDecisionsPerClaim: 20,
    },
  };
  assert.deepEqual(autoDecideVerdicts(config), {
    ...everyAutoDecideClass('class-off'),
    decisionIssue: { class: 'decisionIssue', verdict: 'enabled' },
  });
  const normalized = normalizePolicyConfig(config).autoDecide;
  assert.equal(normalized.maxPendingConfirmations, 1);
  assert.equal(normalized.maxDecisionsPerClaim, 20);
  assert.equal(normalized.decisionIssue.enabled, true);
});

test('autoDecide: a valid confirmationLabelName survives any sibling error (#4956)', () => {
  const siblings: Record<string, unknown>[] = [
    { otherClass: {} },
    { maxPendingConfirmations: 0 },
    { maxDecisionsPerClaim: 'many' },
    { decisionIssue: { enabled: 'yes' } },
    { worktreeRemnant: { quietWindow: 'PT0S' } },
  ];
  for (const sibling of siblings) {
    const config = {
      autoDecide: { ...sibling, confirmationLabelName: ' Auto Confirm ' },
    };
    assert.equal(
      normalizePolicyConfig(config).autoDecide.confirmationLabelName,
      ' Auto Confirm ',
      JSON.stringify(sibling),
    );
  }
  for (const confirmationLabelName of ['', '   ', 7, null]) {
    assert.equal(
      normalizePolicyConfig({ autoDecide: { confirmationLabelName } })
        .autoDecide.confirmationLabelName,
      'status:needs-confirmation',
      JSON.stringify(confirmationLabelName),
    );
  }
});

test('autoDecide: a confirmation label that reuses another IDD label is reported per setting (#4956)', () => {
  assert.deepEqual(findAutoDecideLabelCollisions({}), []);
  assert.deepEqual(
    findAutoDecideLabelCollisions({
      autoDecide: { confirmationLabelName: ' Status:Needs-Decision ' },
    }),
    [
      {
        setting: 'labels.needsDecisionLabelName',
        labelName: 'status:needs-decision',
      },
    ],
  );
  const config = {
    autoDecide: { confirmationLabelName: 'hold' },
    issueAuthoring: { authoringLabelName: 'HOLD' },
    labels: {
      authoringOnlyLabelName: ' hold ',
      needsDecisionLabelName: 'Hold',
      blockedByHumanLabelName: 'hold\t',
      roadmapLabelName: 'hold',
    },
    approvalSignals: { readyLabelName: 'hOLD' },
  };
  const expected = [
    { setting: 'issueAuthoring.authoringLabelName', labelName: 'HOLD' },
    { setting: 'labels.authoringOnlyLabelName', labelName: ' hold ' },
    { setting: 'labels.needsDecisionLabelName', labelName: 'Hold' },
    { setting: 'labels.blockedByHumanLabelName', labelName: 'hold\t' },
    { setting: 'labels.roadmapLabelName', labelName: 'hold' },
    { setting: 'approvalSignals.readyLabelName', labelName: 'hOLD' },
  ];
  assert.deepEqual(findAutoDecideLabelCollisions(config), expected);
  // An already normalized document gives the same answer.
  assert.deepEqual(
    findAutoDecideLabelCollisions(normalizePolicyConfig(config)),
    expected,
  );
  assert.deepEqual(
    findAutoDecideLabelCollisions({
      autoDecide: { confirmationLabelName: 'idd:ready' },
    }),
    [{ setting: 'approvalSignals.readyLabelName', labelName: 'idd:ready' }],
  );
  assert.deepEqual(
    findAutoDecideLabelCollisions({
      autoDecide: { confirmationLabelName: 'status:needs-confirmation-2' },
    }),
    [],
  );
  // A blank configured name is compared as the default it normalizes to.
  assert.deepEqual(
    findAutoDecideLabelCollisions({
      autoDecide: { confirmationLabelName: '  ' },
      labels: { needsDecisionLabelName: 'status:needs-confirmation' },
    }),
    [
      {
        setting: 'labels.needsDecisionLabelName',
        labelName: 'status:needs-confirmation',
      },
    ],
  );
});

test('autoDecide: an inherited value counts as absent, so an inherited enabled true stays class-off (#4990)', () => {
  // JSON.parse yields own properties only; these non-JSON inputs check that
  // the readers agree with the Object.keys unknown-key checks.
  const cases: [string, unknown][] = [
    [
      'inherited class',
      { autoDecide: Object.create({ decisionIssue: { enabled: true } }) },
    ],
    [
      'inherited enabled',
      { autoDecide: { decisionIssue: Object.create({ enabled: true }) } },
    ],
    [
      'inherited root',
      Object.create({
        autoDecide: {
          decisionIssue: { enabled: true },
          maxPendingConfirmations: 5,
          confirmationLabelName: 'auto:confirm',
          worktreeRemnant: { quietWindow: 'PT30M' },
        },
      }),
    ],
    [
      'inherited caps, label, and class',
      {
        autoDecide: Object.create({
          maxPendingConfirmations: 5,
          maxDecisionsPerClaim: 7,
          confirmationLabelName: 'auto:confirm',
          worktreeRemnant: { enabled: true, quietWindow: 'PT30M' },
        }),
      },
    ],
    [
      'inherited valid quietWindow',
      {
        autoDecide: {
          worktreeRemnant: Object.create({ quietWindow: 'PT45M' }),
        },
      },
    ],
    [
      'inherited malformed quietWindow',
      {
        autoDecide: { worktreeRemnant: Object.create({ quietWindow: 'PT0S' }) },
      },
    ],
    [
      'inherited malformed values',
      {
        autoDecide: Object.create({
          maxPendingConfirmations: 0,
          confirmationLabelName: '  ',
          b1Leftover: { enabled: 'yes' },
        }),
      },
    ],
  ];
  for (const [label, config] of cases) {
    assert.deepEqual(
      autoDecideVerdicts(config),
      everyAutoDecideClass('class-off'),
      label,
    );
    assert.deepEqual(
      normalizePolicyConfig(config).autoDecide,
      POLICY_DEFAULTS.autoDecide,
      label,
    );
  }
});

test('resolveMergePolicy gives a string to every tier and an absent value the human_merge default (#5210)', () => {
  assert.deepEqual(resolveMergePolicy(undefined, null), {
    ok: true,
    policy: 'human_merge',
  });
  assert.deepEqual(resolveMergePolicy('fully_autonomous_merge', null), {
    ok: true,
    policy: 'fully_autonomous_merge',
  });
  assert.deepEqual(resolveMergePolicy('separate_merge_agent', 'lightweight'), {
    ok: true,
    policy: 'separate_merge_agent',
  });
});

test('resolveMergePolicy picks the named tier of a complete object and fails otherwise (#5210)', () => {
  const tiers = {
    frontier: 'fully_autonomous_merge',
    'middle-tier': 'human_merge',
    lightweight: 'separate_merge_agent',
  };
  assert.deepEqual(resolveMergePolicy(tiers, 'frontier'), {
    ok: true,
    policy: 'fully_autonomous_merge',
  });
  assert.deepEqual(resolveMergePolicy(tiers, 'middle-tier'), {
    ok: true,
    policy: 'human_merge',
  });
  assert.deepEqual(resolveMergePolicy(tiers, 'lightweight'), {
    ok: true,
    policy: 'separate_merge_agent',
  });
  for (const tier of [null, '', 'premium']) {
    assert.equal(
      resolveMergePolicy(tiers, tier).ok,
      false,
      `tier ${JSON.stringify(tier)} must fail`,
    );
  }
  assert.equal(
    resolveMergePolicy(
      { frontier: 'human_merge', 'middle-tier': 'human_merge' },
      'frontier',
    ).ok,
    false,
    'a partial object fails',
  );
  assert.equal(
    resolveMergePolicy({ ...tiers, extra: 'human_merge' }, 'frontier').ok,
    false,
    'an extra key fails',
  );
  assert.equal(
    resolveMergePolicy({ ...tiers, lightweight: 'auto' }, 'lightweight').ok,
    false,
    'a value outside the enum fails',
  );
  assert.equal(
    resolveMergePolicy('auto', null).ok,
    false,
    'an unknown string fails',
  );
  assert.equal(resolveMergePolicy(null, null).ok, false, 'null fails');
  assert.equal(
    resolveMergePolicy(['human_merge'], null).ok,
    false,
    'an array fails',
  );
});

test('the schema-valid per-tier fixture validates before the resolver reads it (#5210)', () => {
  const fixture = loadJson(
    'fixtures/schemas/policy.merge-by-tier.valid.json',
  ) as Record<string, unknown>;
  assert.deepEqual(
    validate(fixture, loadJson('schemas/policy.schema.json')),
    [],
  );
  assert.deepEqual(resolveMergePolicy(fixture.mergePolicy, 'frontier'), {
    ok: true,
    policy: 'fully_autonomous_merge',
  });
  assert.deepEqual(resolveMergePolicy(fixture.mergePolicy, 'lightweight'), {
    ok: true,
    policy: 'human_merge',
  });
});
