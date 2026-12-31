import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  createPhaseIdResolver,
  normalizePhaseIdToken,
  resolvePhaseId,
} from '../src/scripts/phase-id-resolver.mts';
import { readJson } from './test-utils.mts';

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

test('resolves canonical IDs without mutation', () => {
  const result = resolvePhaseId('A4_5');
  assert.equal(result.canonicalPhaseId, 'A4_5');
  assert.equal(result.matchedBy, 'canonical');
});

test('includes A0 as a canonical phase ID', () => {
  const result = resolvePhaseId('A0');
  assert.equal(result.canonicalPhaseId, 'A0');
  assert.equal(result.matchedBy, 'canonical');
});

test('resolves dotted and hyphen aliases to canonical IDs', () => {
  assert.equal(resolvePhaseId('A4.5').canonicalPhaseId, 'A4_5');
  assert.equal(resolvePhaseId('A4-5').canonicalPhaseId, 'A4_5');
});

test('resolves documented legacy aliases to canonical IDs', () => {
  const aliases = {
    A0_O: ['A0-O', 'A0O'],
    A0_T: ['A0-T', 'A0T'],
    A0_C: ['A0-C', 'A0C'],
    A1_5: ['A1.5', 'A1-5', 'A15'],
    A3_5: ['A3.5', 'A3-5', 'A35'],
    A4_5: ['A4.5', 'A4-5', 'A45'],
    F2_5: ['F2.5', 'F2-5', 'F25'],
  };

  for (const [canonical, variants] of Object.entries(aliases)) {
    for (const variant of variants) {
      const result = resolvePhaseId(variant);
      assert.equal(
        result.canonicalPhaseId,
        canonical,
        `${variant} -> ${canonical}`,
      );
      assert.equal(result.matchedBy, 'legacy-alias');
    }
  }
});

test('resolves the draft-carrier phase A0-C by both aliases and by its canonical ID', () => {
  assert.equal(resolvePhaseId('A0_C').canonicalPhaseId, 'A0_C');
  assert.equal(resolvePhaseId('A0_C').matchedBy, 'canonical');
  for (const alias of ['A0-C', 'A0C', 'a0-c']) {
    const result = resolvePhaseId(alias);
    assert.equal(result.canonicalPhaseId, 'A0_C', alias);
    assert.equal(result.matchedBy, 'legacy-alias', alias);
  }
});

test('keeps the deliberate non-IDs unknown: bare A, stop, and the D3 checkpoints', () => {
  for (const input of ['A', 'stop', 'D3.5', 'D3.6', 'D3.7']) {
    assert.throws(
      () => resolvePhaseId(input),
      (error) =>
        Boolean(error) &&
        (error as { code?: unknown }).code === 'unknown_phase_id',
      input,
    );
  }
});

test('normalization is deterministic across repeated separators', () => {
  assert.equal(normalizePhaseIdToken('  a4...5  '), 'A4_5');
  assert.equal(normalizePhaseIdToken('A4---5'), 'A4_5');
  assert.equal(normalizePhaseIdToken('A4/5'), 'A4_5');
  assert.equal(normalizePhaseIdToken('A4 : 5'), 'A4_5');
  assert.equal(normalizePhaseIdToken('A4\\5'), 'A4_5');
});

test('throws explicit unknown phase diagnostics for unsupported IDs', () => {
  assert.throws(
    () => resolvePhaseId('Z99'),
    (error) =>
      Boolean(error) &&
      (error as { code?: unknown }).code === 'unknown_phase_id',
  );
});

test('throws explicit invalid diagnostics for malformed IDs', () => {
  assert.throws(
    () => resolvePhaseId('A4$5'),
    (error) =>
      Boolean(error) &&
      (error as { code?: unknown }).code === 'invalid_phase_id',
  );
});

test('throws explicit invalid diagnostics for unsupported alias punctuation', () => {
  for (const alias of ['A4(5)', 'A4,5', 'A4#5']) {
    assert.throws(
      () => resolvePhaseId(alias),
      (error) =>
        Boolean(error) &&
        (error as { code?: unknown }).code === 'invalid_phase_id',
    );
  }
});

test('detects ambiguous alias configuration', () => {
  assert.throws(
    () =>
      createPhaseIdResolver({
        canonicalPhaseIds: ['A4_5', 'F2_5'],
        legacyAliases: {
          A4_5: ['X-5'],
          F2_5: ['x-5'],
        },
      }),
    (error) =>
      Boolean(error) &&
      (error as { code?: unknown }).code === 'ambiguous_alias_configuration',
  );
});

test('CLI resolves A0-C to the canonical A0_C and exits 0', () => {
  const output = execFileSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts/phase-id-resolver.mjs'), '--phase-id', 'A0-C'],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.canonicalPhaseId, 'A0_C');
  assert.equal(parsed.matchedBy, 'legacy-alias');
});

test('CLI prints canonical machine-facing output', () => {
  const output = execFileSync(
    process.execPath,
    [join(REPO_ROOT, 'scripts/phase-id-resolver.mjs'), '--phase-id', 'A4.5'],
    { encoding: 'utf8' },
  );
  const parsed = JSON.parse(output);
  assert.equal(parsed.canonicalPhaseId, 'A4_5');
  assert.equal(parsed.matchedBy, 'legacy-alias');
});

// The deferred-watermark route is defined by the instruction files: when the E1
// watermark is deferred, E3 with an empty list and E8 with no accepted item go
// to E14, then E15, then E1. The schema audit's PHASE-GRAPH-NORMALIZED rule
// checks that every edge names an existing node, not which edges exist, so
// without this test either E14 edge could be removed with every other test
// still passing (#5856). It is the one live-graph check in this suite: the
// audit, which would be its natural home, is outside that issue's scope.
test('the phase graph keeps the deferred-watermark route E3/E8 to E14 to E15 to E1', () => {
  const graph = readJson('schemas/phase-graph.json') as {
    nodes: Array<{ id: string; next: string[] }>;
  };
  const nextOf = (id: string): string[] => {
    const node = graph.nodes.find((candidate) => candidate.id === id);
    assert.ok(node, `phase graph has a node ${id}`);
    return node.next;
  };
  for (const [from, to] of [
    ['E3', 'E14'],
    ['E8', 'E14'],
    ['E14', 'E15'],
    ['E15', 'E1'],
  ] as const) {
    const next = nextOf(from);
    assert.ok(next.includes(to), `${from} leads to ${to}; next is [${next}]`);
  }
});

// The live phase-graph normalization and resume-route agreements moved out of
// this suite (#3751): PHASE-GRAPH-NORMALIZED and RESUME-ROUTE-ENUM in
// scripts/repository-schema-audit.mjs (run by `audit-docs --check`) enforce
// them against the repository; the resolver units stay here.

test('resolves the documented Resume phase, preserving its configured casing', () => {
  assert.equal(resolvePhaseId('Resume').canonicalPhaseId, 'Resume');
  assert.equal(resolvePhaseId('resume').canonicalPhaseId, 'Resume');
  assert.equal(resolvePhaseId('RESUME').canonicalPhaseId, 'Resume');
});

test('emits a configured mixed-case canonical id with its original casing', () => {
  const resolution = resolvePhaseId('handoff', {
    canonicalPhaseIds: ['Handoff'],
    legacyAliases: {},
  });
  assert.equal(resolution.canonicalPhaseId, 'Handoff');
});

test('resolves separator-normalized canonical forms to the canonical id', () => {
  for (const input of ['A4---5', 'A4/5', 'A4 5', 'A4:5']) {
    assert.equal(
      resolvePhaseId(input).canonicalPhaseId,
      'A4_5',
      `${input} should resolve to A4_5`,
    );
  }
  // the dotted/hyphenated legacy aliases keep resolving as before
  assert.equal(resolvePhaseId('A4.5').canonicalPhaseId, 'A4_5');
  assert.equal(resolvePhaseId('A4.5').matchedBy, 'legacy-alias');
});
