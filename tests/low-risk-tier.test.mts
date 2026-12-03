import assert from 'node:assert/strict';
import { test } from 'node:test';

import {
  classifyLowRiskTier,
  isSafetyPath,
} from '../src/scripts/low-risk-tier.mts';

// One example path per safety entry: the seven prefixes, then the two exact
// root files (kurone-kito/idd-skill#5349, decision 5).
const SAFETY_EXAMPLES = [
  'src/x.mts',
  'scripts/x.mjs',
  'bin/x',
  '.github/workflows/x.yml',
  '.github/idd/x.json',
  '.github/instructions/x.md',
  'idd-template/x.md',
  'package.json',
  'pnpm-lock.yaml',
] as const;

for (const path of SAFETY_EXAMPLES) {
  test(`a change to ${path} alone is not low risk and is a safety hit`, () => {
    assert.equal(isSafetyPath(path), true);
    const result = classifyLowRiskTier([path]);
    assert.equal(result.lowRisk, false);
    assert.ok(result.safetyPathHits.includes(path));
  });
}

test('docs/package.json is not a safety path and is low risk alone', () => {
  assert.equal(isSafetyPath('docs/package.json'), false);
  const result = classifyLowRiskTier(['docs/package.json']);
  assert.equal(result.lowRisk, true);
  assert.deepEqual(result.safetyPathHits, []);
});

test('a docs-only change is low risk', () => {
  const result = classifyLowRiskTier(['docs/a.md', 'docs/sub/b.md']);
  assert.equal(result.lowRisk, true);
  assert.deepEqual(result.safetyPathHits, []);
});

test('a tests-only change is low risk', () => {
  const result = classifyLowRiskTier(['tests/a.test.mts']);
  assert.equal(result.lowRisk, true);
  assert.deepEqual(result.safetyPathHits, []);
});

test('a mixed docs and src change is not low risk', () => {
  const result = classifyLowRiskTier(['docs/a.md', 'src/x.mts']);
  assert.equal(result.lowRisk, false);
  assert.deepEqual(result.safetyPathHits, ['src/x.mts']);
});

test('a path under idd-template/docs/ is not low risk: the safety prefix wins', () => {
  const path = 'idd-template/docs/x.md';
  assert.equal(isSafetyPath(path), true);
  const result = classifyLowRiskTier([path]);
  assert.equal(result.lowRisk, false);
  assert.ok(result.safetyPathHits.includes(path));
});

test('two safety paths in one list both appear in safetyPathHits', () => {
  const result = classifyLowRiskTier([
    'src/x.mts',
    'docs/a.md',
    'package.json',
  ]);
  assert.equal(result.lowRisk, false);
  assert.deepEqual(result.safetyPathHits, ['src/x.mts', 'package.json']);
});

test('the empty list is not low risk', () => {
  const result = classifyLowRiskTier([]);
  assert.equal(result.lowRisk, false);
  assert.deepEqual(result.safetyPathHits, []);
});

test('a path outside docs/, tests/, and the safety entries is not low risk', () => {
  const result = classifyLowRiskTier(['README.md']);
  assert.equal(isSafetyPath('README.md'), false);
  assert.equal(result.lowRisk, false);
  assert.deepEqual(result.safetyPathHits, []);
});

// A prefix needs its trailing slash: a sibling name that only starts with a
// prefix's letters is neither a safety path nor under the allowlist.
for (const path of ['source/x.mts', 'binary/x', 'package.json.bak']) {
  test(`${path} is not a safety path`, () => {
    assert.equal(isSafetyPath(path), false);
    const result = classifyLowRiskTier([path]);
    assert.equal(result.lowRisk, false);
    assert.deepEqual(result.safetyPathHits, []);
  });
}

for (const path of ['docs-old/a.md', 'testsuite/a.test.mts']) {
  test(`${path} is not under docs/ or tests/`, () => {
    assert.equal(isSafetyPath(path), false);
    const result = classifyLowRiskTier([path]);
    assert.equal(result.lowRisk, false);
    assert.deepEqual(result.safetyPathHits, []);
  });
}

test('a rename out of a safety path stays not low risk through its previous path', () => {
  // The caller lists the new path and the previous path of a renamed file.
  const result = classifyLowRiskTier(['docs/x.md', 'src/x.mts']);
  assert.equal(result.lowRisk, false);
  assert.ok(result.safetyPathHits.includes('src/x.mts'));
});

const MALFORMED_PATHS: readonly (readonly [string, string])[] = [
  ['the empty string', ''],
  ['a path that starts with ./', './docs/a.md'],
  ['a path that starts with /', '/docs/a.md'],
  ['a path with a backslash', 'docs\\a.md'],
  ['a path with a .. segment', 'docs/../src/x.mts'],
];

for (const [label, path] of MALFORMED_PATHS) {
  test(`${label} fails closed as a safety path`, () => {
    assert.equal(isSafetyPath(path), true);
    const result = classifyLowRiskTier([path]);
    assert.equal(result.lowRisk, false);
    assert.ok(result.safetyPathHits.includes(path));
  });

  test(`${label} mixed with a docs/ path is not low risk`, () => {
    const result = classifyLowRiskTier(['docs/a.md', path]);
    assert.equal(result.lowRisk, false);
    assert.deepEqual(result.safetyPathHits, [path]);
  });
}

test('a .. inside a file name is not a .. segment', () => {
  assert.equal(isSafetyPath('docs/a..b.md'), false);
  assert.equal(classifyLowRiskTier(['docs/a..b.md']).lowRisk, true);
});
