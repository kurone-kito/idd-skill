import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { reviewPolicyNotApplicableReason } from '../src/scripts/advisory-convergence.mts';
import {
  DEFAULT_REVIEW_WAIT_QUIET_WINDOW_MINUTES,
  isQuietWindowPolicy,
  resolveReviewWaitPolicy,
} from '../src/scripts/advisory-wait-policy.mts';
import { buildHelperRuntimeManifest } from '../src/scripts/helper-runtime-manifest.mts';
import { createPhaseIdResolver } from '../src/scripts/phase-id-resolver.mts';
import {
  parseClaimComment,
  parseForcedHandoffComment,
} from '../src/scripts/protocol-helpers.mts';
import {
  checkSchemaKeywords,
  discoverSchemaCases,
  loadJson,
  loadJsonDocument,
  validate,
  validateConfigSection,
  validateFixture,
  validatePhaseGraph,
} from '../src/scripts/validate-schemas.mts';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));

// Structural views of loaded JSON fixtures. Tests mutate or spread the
// parsed documents to probe schema acceptance, so these casts stay
// deliberately loose — the schema, not the type system, is under test.
type JsonRecord = Record<string, unknown>;
type PolicyFixture = JsonRecord & {
  advisoryWait: {
    requestCap?: unknown;
    convergenceScope?: unknown;
    recoveryCycleCap?: unknown;
    terminalWindow?: unknown;
    firstFixPushSecondaryWait?: unknown;
  };
};

const PROVISIONAL_EVIDENCE_URL =
  'https://github.com/kurone-kito/idd-skill/issues/4519';

function buildProvisionalDecisionRecord(event: JsonRecord): JsonRecord {
  return {
    schemaVersion: 1,
    recordId: 'record-4519-decision-1',
    source: {
      repository: 'kurone-kito/idd-skill',
      issueNumber: 4519,
      snapshot: {
        title: 'Example decision source',
        bodySha256: 'a'.repeat(64),
        updatedAt: '2026-10-20T00:00:00Z',
      },
    },
    bundleGeneration: 1,
    decisionGeneration: 1,
    claimLineage: [
      {
        claimId: 'claim-4519-1',
        agentId: 'codex-example',
        branch: 'issue/4519-example-decision',
        claimedAt: '2026-10-20T00:00:00Z',
      },
    ],
    evidenceReferences: [PROVISIONAL_EVIDENCE_URL],
    event,
  };
}

function provisionalDecisionEvent(type: string): JsonRecord {
  switch (type) {
    case 'selected':
      return {
        type,
        question: 'Which behavior should the provisional implementation use?',
        selectedOption: {
          id: 'option-a',
          description: 'Keep the existing behavior',
          feasibilityRationale:
            'The current implementation already supports it.',
          requirementFit: 'It meets the verified requirement.',
          consequences: 'No migration is needed for current users.',
          verification: 'Run the targeted schema validation checks.',
          reversalOrMigration: 'No reversal or migration is required.',
          rationale: 'It meets the verified requirement with no migration.',
        },
        feasibleAlternatives: [
          {
            id: 'option-b',
            description: 'Adopt the alternate behavior',
            feasibilityRationale: 'The repository can support this option.',
            requirementFit: 'It also meets the verified requirement.',
            consequences: 'It adds migration work for existing records.',
            verification: 'Validate migrated records against the schema.',
            reversalOrMigration: 'Existing records need a migration.',
            comparison: 'It adds migration work without improving the fit.',
            rejectionReason: 'Option A better matches the current evidence.',
          },
        ],
        executionCriteria: [
          'The selected behavior passes its targeted checks.',
        ],
      };
    case 'work-started':
      return {
        type,
        startedAt: '2026-10-20T00:00:00Z',
        planReference: PROVISIONAL_EVIDENCE_URL,
      };
    case 'work-completed':
      return {
        type,
        result: {
          kind: 'merged-pull-request',
          reference: 'https://github.com/kurone-kito/idd-skill/pull/1',
          verifiedAt: '2026-10-20T00:00:00Z',
          headSha: 'b'.repeat(40),
          mergeCommitSha: 'c'.repeat(40),
        },
      };
    case 'confirmed':
      return {
        type,
        confirmation: {
          commentUrl: `${PROVISIONAL_EVIDENCE_URL}#issuecomment-1`,
          response: 'accepted',
          confirmedAt: '2026-10-20T00:00:00Z',
          confirmedBy: 'maintainer-example',
        },
      };
    case 'rework-requested':
      return {
        type,
        reworkRequest: {
          commentUrl: `${PROVISIONAL_EVIDENCE_URL}#issuecomment-2`,
          requestedAt: '2026-10-20T00:00:00Z',
          requestedOptionId: 'option-b',
          rationale: 'The alternate option is preferred after review.',
        },
      };
    case 'rework-authored':
      return {
        type,
        reworkRoadmap: {
          roadmapIssueNumber: 4519,
          roadmapMarkerId: 'decision-rework-4519-1',
          authoringSetId: 'set-4519-rework-1',
          url: PROVISIONAL_EVIDENCE_URL,
        },
      };
    default:
      throw new Error(
        `Unsupported provisional decision event fixture: ${type}`,
      );
  }
}

// ---------------------------------------------------------------------------
// Schema keyword hygiene — no unsupported keywords allowed
// ---------------------------------------------------------------------------

test('claim-marker schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/claim-marker.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('forced-handoff-marker schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/forced-handoff-marker.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('live-status-digest schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/live-status-digest.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('advisory-wait-state schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/advisory-wait-state.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('pre-merge-readiness schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/pre-merge-readiness.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('pre-merge-readiness schema publishes metadata fields', () => {
  const schema = loadJson(
    'schemas/pre-merge-readiness.schema.json',
  ) as JsonRecord;
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(
    schema.$id,
    'https://kurone-kito.github.io/idd-skill/schemas/pre-merge-readiness.schema.json',
  );
  assert.equal(schema.title, 'Pre-Merge Readiness');
  assert.equal(
    schema.description,
    'Read-only pre-merge readiness evidence snapshot for a PR head.',
  );
});

test('idd-merge-execute schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/idd-merge-execute.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('idd-merge-execute schema publishes metadata fields', () => {
  const schema = loadJson(
    'schemas/idd-merge-execute.schema.json',
  ) as JsonRecord;
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(
    schema.$id,
    'https://kurone-kito.github.io/idd-skill/schemas/idd-merge-execute.schema.json',
  );
  assert.equal(schema.title, 'IDD Merge Execute');
  assert.equal(
    schema.description,
    'F3 merge-gate verdict and (under --apply) execution result for a PR head.',
  );
});

test('policy schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/policy.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('user-global config schema uses only supported local refs and oneOf', () => {
  const schema = loadJson('schemas/user-global-config.schema.json');
  assert.deepEqual(
    checkSchemaKeywords(schema, '$', {
      root: REPO_ROOT,
      schemaPath: 'schemas/user-global-config.schema.json',
    }),
    [],
  );
});

/** The one optional commands entry that the user-global partial does not take (#5417). */
const USER_GLOBAL_EXCLUDED_COMMANDS = ['pre-push-validate-windows'];

function partialSourceFor(field: string, source: unknown): unknown {
  if (field !== 'commands' || typeof source !== 'object' || source === null) {
    return source;
  }
  const node = source as { properties?: Record<string, unknown> };
  const properties = { ...(node.properties ?? {}) };
  for (const name of USER_GLOBAL_EXCLUDED_COMMANDS) delete properties[name];
  return { ...node, properties };
}

test('user-global partial object definitions preserve policy leaf constraints', () => {
  const policy = loadJson('schemas/policy.schema.json') as {
    properties: Record<string, unknown>;
  };
  const userGlobal = loadJson('schemas/user-global-config.schema.json') as {
    $defs: Record<string, unknown>;
  };
  const partialFields = [
    'claimTiming',
    'commands',
    'helperRuntime',
    'critiqueLoop',
    'issueAuthoring',
  ];

  function expectedPartialShape(
    value: unknown,
    field: string,
    nestedPath: string[] = [],
  ): unknown {
    if (typeof value !== 'object' || value === null || Array.isArray(value))
      return value;
    const node = value as Record<string, unknown>;
    const expected: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(node)) {
      if (key === 'required' || key === 'description') continue;
      if (key !== 'properties' || typeof child !== 'object' || child === null) {
        expected[key] = child;
        continue;
      }
      expected.properties = Object.fromEntries(
        Object.entries(child).map(([name, propertySchema]) => {
          const path = [...nestedPath, name];
          const property = propertySchema as Record<string, unknown>;
          if (property.properties && typeof property.properties === 'object') {
            return [name, expectedPartialShape(propertySchema, field, path)];
          }
          const tokens = [field, ...path].map((token) =>
            token.replaceAll('~', '~0').replaceAll('/', '~1'),
          );
          return [
            name,
            {
              $ref: `policy.schema.json#/properties/${tokens.join('/properties/')}`,
            },
          ];
        }),
      );
    }
    return expected;
  }

  function withoutDescriptions(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(withoutDescriptions);
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => key !== 'description')
        .map(([key, child]) => [key, withoutDescriptions(child)]),
    );
  }

  for (const field of partialFields) {
    const definitionName = `partial${field[0]?.toUpperCase()}${field.slice(1)}`;
    const source = policy.properties[field];
    const partial = userGlobal.$defs[definitionName];
    assert.ok(source, `policy schema must declare ${field}`);
    assert.ok(partial, `user-global schema must define ${definitionName}`);
    if (field === 'commands') {
      const policyNames = Object.keys(
        (source as { properties: Record<string, unknown> }).properties,
      );
      const partialNames = Object.keys(
        (partial as { properties?: Record<string, unknown> }).properties ?? {},
      );
      assert.deepEqual(
        policyNames.filter((name) => !partialNames.includes(name)),
        USER_GLOBAL_EXCLUDED_COMMANDS,
      );
    }
    assert.deepEqual(
      withoutDescriptions(partial),
      expectedPartialShape(partialSourceFor(field, source), field),
      field,
    );
  }
});

test('schema refs validate policy property targets and reject remote or escaping refs', () => {
  const context = {
    root: REPO_ROOT,
    schemaPath: 'schemas/user-global-config.schema.json',
  };
  const reference = { $ref: 'policy.schema.json#/properties/markerPrefix' };
  assert.deepEqual(validate('idd-operator', reference, '$', context), []);
  assert.ok(validate('Bad', reference, '$', context).length > 0);

  for (const ref of [
    'https://example.test/schema.json',
    '../policy.schema.json#/properties/markerPrefix',
    'policy.schema.json#/properties/not-a-policy-field',
    'policy.schema.json#/properties/constructor',
    'policy.schema.json#/properties/toString',
  ]) {
    const errors = checkSchemaKeywords({ $ref: ref }, '$', context);
    assert.ok(errors.length > 0, `expected ${ref} to be rejected`);
  }
  assert.ok(
    validate(
      42,
      { $ref: 'policy.schema.json#/properties/constructor' },
      '$',
      context,
    ).some((error) => error.includes('unresolved $ref')),
  );
  assert.ok(
    checkSchemaKeywords({ $ref: reference.$ref }).some((error) =>
      error.includes('without schema source context'),
    ),
  );
});

test('policy schema accepts distinct dotted x-extension keys', () => {
  const policy = loadJson('fixtures/schemas/policy.valid.json') as JsonRecord;
  policy['x-a.b'] = 'literal extension';
  policy['x-a'] = { b: 'nested extension' };
  assert.deepEqual(
    validate(policy, loadJson('schemas/policy.schema.json')),
    [],
  );
});

test('policy schema takes mergePolicy and mergePolicyAck as a string or a per-tier object', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const tiered = loadJson(
    'fixtures/schemas/policy.merge-by-tier.valid.json',
  ) as JsonRecord;
  assert.deepEqual(validate(tiered, schema), []);
  assert.notDeepEqual(
    validate(
      loadJson('fixtures/schemas/policy.merge-by-tier.invalid.json'),
      schema,
    ),
    [],
    'a tier object missing lightweight must fail',
  );

  const tiers: Record<string, string> = {
    frontier: 'fully_autonomous_merge',
    'middle-tier': 'human_merge',
    lightweight: 'human_merge',
  };
  const withPolicy = (
    key: 'mergePolicy' | 'mergePolicyAck',
    value: unknown,
  ): JsonRecord => {
    const doc = loadJson('fixtures/schemas/policy.valid.json') as JsonRecord;
    doc[key] = value;
    return doc;
  };
  assert.deepEqual(validate(withPolicy('mergePolicyAck', tiers), schema), []);
  for (const key of ['mergePolicy', 'mergePolicyAck'] as const) {
    for (const tierKey of Object.keys(tiers)) {
      const withoutTier: Record<string, string> = { ...tiers };
      Reflect.deleteProperty(withoutTier, tierKey);
      assert.notDeepEqual(
        validate(withPolicy(key, withoutTier), schema),
        [],
        `${key} without ${tierKey} must fail`,
      );
      assert.notDeepEqual(
        validate(withPolicy(key, { ...tiers, [tierKey]: 'nope' }), schema),
        [],
        `${key}.${tierKey} with a value outside the enum must fail`,
      );
    }
    assert.notDeepEqual(
      validate(withPolicy(key, { ...tiers, extra: 'human_merge' }), schema),
      [],
      `${key} with an extra tier key must fail`,
    );
  }
});

test('user-global nested policy fields are partial while array entries stay complete', () => {
  const schema = loadJson('schemas/user-global-config.schema.json');
  const context = {
    root: REPO_ROOT,
    schemaPath: 'schemas/user-global-config.schema.json',
  };

  assert.deepEqual(
    validate(
      {
        claimTiming: { staleAge: 'PT24H' },
        helperRuntime: { packageSpec: 'idd-skill@^1.0.0' },
        overrides: [
          {
            match: { repo: 'owner/repo' },
            config: { commands: { 'install-deps': 'pnpm install' } },
          },
        ],
      },
      schema,
      '$',
      context,
    ),
    [],
  );
  assert.ok(
    validate({ claimTiming: { staleAge: 24 } }, schema, '$', context).length >
      0,
  );
  assert.ok(
    validate(
      { ciGate: { externalChecks: { advisory: [{}] } } },
      schema,
      '$',
      context,
    ).some((error) => error.includes('missing required property "selector"')),
  );
});

test('user-global path overrides reject dot segments', () => {
  const schema = loadJson('schemas/user-global-config.schema.json');
  const context = {
    root: REPO_ROOT,
    schemaPath: 'schemas/user-global-config.schema.json',
  };
  const configFor = (path: string) => ({
    overrides: [{ match: { path }, config: { issueScope: 'roadmap-first' } }],
  });

  for (const path of ['team/project', 'team\\project']) {
    assert.deepEqual(validate(configFor(path), schema, '$', context), [], path);
  }
  for (const path of [
    '.',
    '..',
    'team/./project',
    'team/../project',
    'team\n/./project',
    'team\n/../project',
  ]) {
    assert.ok(
      validate(configFor(path), schema, '$', context).length > 0,
      `expected ${path} to be rejected`,
    );
  }
});

test('user-global repo overrides require a GitHub owner/repo slug', () => {
  const schema = loadJson('schemas/user-global-config.schema.json');
  const context = {
    root: REPO_ROOT,
    schemaPath: 'schemas/user-global-config.schema.json',
  };
  const configFor = (repo: string) => ({
    overrides: [{ match: { repo }, config: { issueScope: 'roadmap-first' } }],
  });

  assert.deepEqual(validate(configFor('owner/repo'), schema, '$', context), []);
  for (const repo of [
    'owner/repo?query',
    'owner/repo#fragment',
    'owner/repo name',
    './repo',
    'owner/..',
  ]) {
    assert.ok(
      validate(configFor(repo), schema, '$', context).length > 0,
      `expected ${repo} to be rejected`,
    );
  }
});

test('oneOf requires exactly one matching branch', () => {
  const exclusiveMatch = {
    oneOf: [
      {
        type: 'object',
        required: ['repo'],
        properties: { repo: { type: 'string' } },
        additionalProperties: false,
      },
      {
        type: 'object',
        required: ['path'],
        properties: { path: { type: 'string' } },
        additionalProperties: false,
      },
    ],
  };
  assert.ok(
    validate({}, exclusiveMatch).some((error) => error.includes('got 0')),
  );
  assert.deepEqual(validate({ repo: 'owner/repo' }, exclusiveMatch), []);
  assert.ok(
    validate(
      { one: true },
      { oneOf: [{ type: 'object' }, { type: 'object' }] },
    ).some((error) => error.includes('got 2')),
  );
});

test('policy schema declares ciWait only once at the top level', () => {
  const schemaText = readFileSync(
    new URL('../schemas/policy.schema.json', import.meta.url),
    'utf8',
  );
  const ciWaitMatches = [...schemaText.matchAll(/^\s{4}"ciWait": \{$/gm)];
  assert.equal(ciWaitMatches.length, 1);
});

test('policy schema declares ciGate only once at the top level', () => {
  const schemaText = readFileSync(
    new URL('../schemas/policy.schema.json', import.meta.url),
    'utf8',
  );
  const ciGateMatches = [...schemaText.matchAll(/^\s{4}"ciGate": \{$/gm)];
  assert.equal(ciGateMatches.length, 1);
});

test('every reachable property in every published schema has a description', () => {
  // Recursively walks each schema's `properties` keyword nesting, plus any
  // schema-bearing `items` node so an object property nested inside an
  // array (e.g. `ciGate.externalChecks.advisory.items.matchMode`) is
  // included too -- widening #1793's policy-only, items-excluded walk to
  // every published schema. `items` itself is a schema keyword node, not a
  // named property, so it is traversed transparently without requiring a
  // description of its own; only the named properties reachable through it
  // are checked, matching `patternProperties` / `additionalProperties`
  // staying out of scope for the same reason.
  interface SchemaPropertyNode {
    description?: unknown;
    $ref?: unknown;
    properties?: Record<string, SchemaPropertyNode>;
    items?: SchemaPropertyNode;
    oneOf?: SchemaPropertyNode[];
  }
  function isSchemaObject(
    node: SchemaPropertyNode | undefined,
  ): node is SchemaPropertyNode {
    return typeof node === 'object' && node !== null && !Array.isArray(node);
  }
  function collectMissingDescriptions(
    node: SchemaPropertyNode | undefined,
    path: string,
    missing: string[],
    visited: { count: number },
    requireDescription: boolean,
    policyProperties: Record<string, SchemaPropertyNode>,
  ): void {
    // A malformed node (non-object, null, or array) fails the description
    // check itself rather than being silently skipped -- otherwise a
    // broken `properties` entry could hide behind a sibling property that
    // still counts toward the per-file visited guard.
    if (requireDescription) {
      visited.count += 1;
      const ref =
        typeof node?.$ref === 'string'
          ? /^policy\.schema\.json#\/properties\/([A-Za-z0-9_$-]+)$/u.exec(
              node.$ref,
            )
          : null;
      const targetName = ref?.[1];
      const target = targetName ? policyProperties[targetName] : undefined;
      if (
        !isSchemaObject(node) ||
        ((typeof node.description !== 'string' ||
          node.description.trim() === '') &&
          (typeof target?.description !== 'string' ||
            target.description.trim() === ''))
      ) {
        missing.push(path);
      }
    }
    if (!isSchemaObject(node)) return;
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      collectMissingDescriptions(
        child,
        `${path}.${key}`,
        missing,
        visited,
        true,
        policyProperties,
      );
    }
    if (isSchemaObject(node.items)) {
      collectMissingDescriptions(
        node.items,
        `${path}[]`,
        missing,
        visited,
        false,
        policyProperties,
      );
    }
    for (const [index, branch] of (node.oneOf ?? []).entries()) {
      collectMissingDescriptions(
        branch,
        `${path}.oneOf[${index}]`,
        missing,
        visited,
        false,
        policyProperties,
      );
    }
  }

  // Discover every published schema from disk rather than naming one, so a
  // newly added schemas/*.schema.json file is covered automatically.
  const schemaFiles = readdirSync(join(REPO_ROOT, 'schemas'))
    .filter((file) => file.endsWith('.schema.json'))
    .sort();
  assert.ok(
    schemaFiles.length > 0,
    'expected at least one schemas/*.schema.json file to discover',
  );

  const missing: string[] = [];
  const policySchema = loadJson('schemas/policy.schema.json') as {
    properties?: Record<string, SchemaPropertyNode>;
  };
  const policyProperties = policySchema.properties ?? {};
  for (const file of schemaFiles) {
    const schema = loadJson(`schemas/${file}`) as {
      properties?: Record<string, SchemaPropertyNode>;
    };
    const topLevelProperties = Object.entries(schema.properties ?? {});
    // An empty or malformed properties tree would otherwise pass the
    // assertion below vacuously; guard against that structurally, per
    // schema, instead of a hard-coded total property count that would
    // need updating on every legitimate schema change.
    assert.ok(
      topLevelProperties.length > 0,
      `expected ${file} to declare at least one top-level property`,
    );
    // A fresh counter per file, not a shared running total: otherwise one
    // schema with a malformed properties map that makes the walker return
    // early (e.g. a non-object property value) could hide behind other
    // schemas' visit counts and still pass the aggregate threshold.
    const visited = { count: 0 };
    for (const [key, child] of topLevelProperties) {
      collectMissingDescriptions(
        child,
        `${file}:${key}`,
        missing,
        visited,
        true,
        policyProperties,
      );
    }
    assert.ok(
      visited.count > 0,
      `expected the walker to visit at least one property in ${file}`,
    );
  }

  assert.deepEqual(
    missing,
    [],
    `Missing "description" on: ${missing.join(', ')}`,
  );
});

test('phase-graph schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/phase-graph.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('checkSchemaKeywords reports unsupported keywords', () => {
  const badSchema = {
    type: 'object',
    anyOf: [{ type: 'string' }],
  };
  const errors = checkSchemaKeywords(badSchema);
  assert.ok(errors.length > 0, 'Expected at least one error');
  assert.ok(
    errors.some((e) => e.includes('anyOf')),
    `Expected 'anyOf' in errors: ${errors}`,
  );
});

test('checkSchemaKeywords accepts a boolean deprecated annotation', () => {
  assert.deepEqual(
    checkSchemaKeywords({ type: 'string', deprecated: true }),
    [],
  );
  assert.deepEqual(
    checkSchemaKeywords({ type: 'string', deprecated: false }),
    [],
  );
  assert.deepEqual(
    checkSchemaKeywords({
      type: 'object',
      properties: { old: { type: 'string', deprecated: true } },
    }),
    [],
  );
  assert.deepEqual(
    checkSchemaKeywords({
      type: 'string',
      oneOf: [{ enum: ['a'], deprecated: true }, { enum: ['b'] }],
    }),
    [],
  );
});

test('checkSchemaKeywords rejects a deprecated annotation that is not a boolean', () => {
  const errors = checkSchemaKeywords({ deprecated: 'yes' });
  assert.equal(errors.length, 1);
  assert.match(errors[0] ?? '', /must be a boolean/);
  assert.match(errors[0] ?? '', /deprecated/);

  const nested = checkSchemaKeywords({
    type: 'string',
    oneOf: [{ enum: ['a'], deprecated: 'x' }],
  });
  assert.equal(nested.length, 1);
  assert.match(nested[0] ?? '', /oneOf\[0\]/);
  assert.match(nested[0] ?? '', /must be a boolean/);
});

test('validate ignores a deprecated annotation (regression guard)', () => {
  assert.deepEqual(validate('x', { type: 'string', deprecated: true }), []);
  assert.ok(validate(1, { type: 'string', deprecated: true }).length > 0);
});

test('checkSchemaKeywords accepts exclusiveMinimum', () => {
  assert.deepEqual(
    checkSchemaKeywords({ type: 'number', exclusiveMinimum: 0 }),
    [],
  );
});

test('checkSchemaKeywords accepts maximum', () => {
  assert.deepEqual(checkSchemaKeywords({ type: 'integer', maximum: 10 }), []);
});

test('validator enforces maximum for numbers', () => {
  const maximum = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(validate(maximum, { type: 'integer', maximum }), []);
  assert.ok(
    validate(maximum + 1, { type: 'integer', maximum }).some((error) =>
      error.includes('maximum'),
    ),
  );
  assert.deepEqual(validate('not a number', { type: 'string', maximum }), []);
});

test('maximum compares preserved JSON number tokens exactly', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-schema-maximum-token-'));
  const schema = {
    type: 'object',
    required: ['value'],
    properties: {
      value: { type: 'number', maximum: Number.MAX_SAFE_INTEGER },
    },
    additionalProperties: false,
  };
  const cases = [
    ['{"value":9007199254740991}', true],
    ['{"value":9007199254740991.4}', false],
    ['{"value":9007199254740990.9}', true],
    ['{"value":9007199254740991.000}', true],
    ['{"value":9007199254740991.4e0000000000000000}', false],
  ] as const;

  try {
    for (const [json, expectedValid] of cases) {
      writeFileSync(join(root, 'record.json'), json);
      const record = loadJson('record.json', root);
      assert.equal(validate(record, schema).length === 0, expectedValid, json);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('maximum compares distinct overflowing JSON number tokens exactly', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-schema-maximum-overflow-'));

  try {
    writeFileSync(
      join(root, 'schema.json'),
      '{"type":"object","required":["value"],"properties":{"value":{"type":"number","maximum":1e999}},"additionalProperties":false}',
    );
    writeFileSync(join(root, 'instance.json'), '{"value":1e999}');

    const schema = loadJson('schema.json', root) as JsonRecord;
    const valueSchema = (schema.properties as JsonRecord).value as JsonRecord;
    assert.equal(valueSchema.maximum, Infinity);
    const equalInstance = loadJson('instance.json', root) as JsonRecord;
    assert.equal(equalInstance.value, Infinity);
    assert.deepEqual(validate(equalInstance, schema), []);

    writeFileSync(join(root, 'instance.json'), '{"value":9e999}');
    const instance = loadJson('instance.json', root) as JsonRecord;
    assert.equal(instance.value, Infinity);
    assert.ok(
      validate(instance, schema).some((error) => error.includes('> maximum')),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('maximum compares underflowed JSON number tokens with zero exactly', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-schema-maximum-underflow-'));
  const schema = {
    type: 'object',
    required: ['value'],
    properties: { value: { type: 'number', maximum: 0 } },
    additionalProperties: false,
  };
  const cases = [
    ['{"value":1e-999999999999999999999999}', false],
    ['{"value":-1e-999999999999999999999999}', true],
    ['{"value":0e999999999999999999999999}', true],
  ] as const;

  try {
    for (const [json, expectedValid] of cases) {
      writeFileSync(join(root, 'record.json'), json);
      const record = loadJson('record.json', root);
      assert.equal(validate(record, schema).length === 0, expectedValid, json);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('numeric bounds compare preserved underflowed schema tokens exactly', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-schema-bound-underflow-'));
  const cases = [
    ['maximum', '{"value":1e-399}', false],
    ['maximum', '{"value":1e-401}', true],
    ['minimum', '{"value":1e-401}', false],
    ['minimum', '{"value":1e-399}', true],
    ['exclusiveMinimum', '{"value":1e-400}', false],
    ['exclusiveMinimum', '{"value":1e-399}', true],
  ] as const;

  try {
    for (const [keyword, instanceJson, expectedValid] of cases) {
      writeFileSync(
        join(root, 'schema.json'),
        `{"type":"object","required":["value"],"properties":{"value":{"type":"number","${keyword}":1e-400}},"additionalProperties":false}`,
      );
      writeFileSync(join(root, 'instance.json'), instanceJson);
      const schema = loadJson('schema.json', root);
      const instance = loadJson('instance.json', root);
      assert.equal(
        validate(instance, schema).length === 0,
        expectedValid,
        `${keyword}: ${instanceJson}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('numeric bounds compare long exponent tokens and fail closed past the limit', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-schema-long-exponent-'));
  const exponent = '1000000000000000';
  const largerMagnitudeExponent = '999999999999999';
  const smallerMagnitudeExponent = '1000000000000001';
  const tooLongExponent = '9'.repeat(1025);
  const cases = [
    ['maximum', `1e-${exponent}`, `1e-${largerMagnitudeExponent}`, false],
    ['maximum', `1e-${exponent}`, `1e-${smallerMagnitudeExponent}`, true],
    ['maximum', `1e-${exponent}`, `2e-${exponent}`, false],
    ['minimum', `1e-${exponent}`, `1e-${smallerMagnitudeExponent}`, false],
    ['minimum', `1e-${exponent}`, `1e-${exponent}`, true],
    ['exclusiveMinimum', `1e-${exponent}`, `1e-${exponent}`, false],
    [
      'exclusiveMinimum',
      `1e-${exponent}`,
      `1e-${largerMagnitudeExponent}`,
      true,
    ],
    ['maximum', `1e-${tooLongExponent}`, `2e-${tooLongExponent}`, false],
  ] as const;

  try {
    for (const [keyword, bound, instanceValue, expectedValid] of cases) {
      writeFileSync(
        join(root, 'schema.json'),
        `{"type":"object","required":["value"],"properties":{"value":{"type":"number","${keyword}":${bound}}},"additionalProperties":false}`,
      );
      writeFileSync(join(root, 'instance.json'), `{"value":${instanceValue}}`);
      const schema = loadJson('schema.json', root);
      const instance = loadJson('instance.json', root);
      assert.equal(
        validate(instance, schema).length === 0,
        expectedValid,
        `${keyword}: ${instanceValue} against ${bound}`,
      );
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('integer validation preserves exact JSON number tokens', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-schema-number-token-'));
  const schema = {
    type: 'object',
    required: ['value'],
    properties: {
      value: { type: 'integer', maximum: Number.MAX_SAFE_INTEGER },
    },
    additionalProperties: false,
  };
  const cases = [
    ['{"value":9007199254740991}', true],
    ['{"value":9007199254740991.0}', true],
    ['{"value":9007199254740991.4}', false],
    ['{"value":9007199254740992}', false],
    ['{"value":1e-400}', false],
    ['{"value":1e1}', true],
  ] as const;

  try {
    for (const [json, expectedValid] of cases) {
      writeFileSync(join(root, 'record.json'), json);
      const record = loadJson('record.json', root);
      assert.equal(validate(record, schema).length === 0, expectedValid, json);
    }

    writeFileSync(join(root, 'record.json'), '{"value":9007199254740991.4}');
    const mutatedRecord = loadJson('record.json', root) as JsonRecord;
    mutatedRecord.value = Number.MAX_SAFE_INTEGER;
    assert.deepEqual(validate(mutatedRecord, schema), []);

    const redefinedRecord = loadJson('record.json', root) as JsonRecord;
    Object.defineProperty(redefinedRecord, 'value', {
      value: Number.MAX_SAFE_INTEGER,
    });
    assert.deepEqual(validate(redefinedRecord, schema), []);

    const frozenRecord = loadJson('record.json', root) as JsonRecord;
    Object.freeze(frozenRecord);
    assert.ok(
      validate(frozenRecord, schema).some((error) =>
        error.includes('expected type "integer"'),
      ),
    );

    const unchangedRecord = loadJson('record.json', root) as JsonRecord;
    const receiver: JsonRecord = {};
    Reflect.set(unchangedRecord, 'value', Number.MAX_SAFE_INTEGER, receiver);
    assert.equal(receiver.value, Number.MAX_SAFE_INTEGER);
    assert.ok(
      validate(unchangedRecord, schema).some((error) =>
        error.includes('expected type "integer"'),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('nested integer validation uses assigned values after mutation', () => {
  const root = mkdtempSync(
    join(tmpdir(), 'idd-schema-nested-number-mutation-'),
  );
  const schema = {
    type: 'object',
    required: ['source'],
    properties: {
      source: {
        type: 'object',
        required: ['issueNumber'],
        properties: {
          issueNumber: {
            type: 'integer',
            maximum: Number.MAX_SAFE_INTEGER,
          },
        },
        additionalProperties: false,
      },
    },
    additionalProperties: false,
  };
  const cases = [
    {
      json: '{"source":{"issueNumber":9007199254740993}}',
      expectedOriginalError: 'maximum',
    },
    {
      json: '{"source":{"issueNumber":9007199254740991.4}}',
      expectedOriginalError: 'expected type "integer"',
    },
  ] as const;

  try {
    for (const { json, expectedOriginalError } of cases) {
      writeFileSync(join(root, 'record.json'), json);
      const record = loadJson('record.json', root) as JsonRecord;
      assert.ok(
        validate(record, schema).some((error) =>
          error.includes(expectedOriginalError),
        ),
        json,
      );

      const source = record.source as JsonRecord;
      source.issueNumber = Number.MAX_SAFE_INTEGER;
      assert.deepEqual(validate(record, schema), [], json);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('root-number validation preserves its exact JSON token', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-schema-root-number-'));
  const schema = {
    type: 'integer',
    maximum: Number.MAX_SAFE_INTEGER,
  };
  const maximumSchema = {
    type: 'number',
    maximum: Number.MAX_SAFE_INTEGER,
  };

  try {
    writeFileSync(join(root, 'record.json'), '9007199254740991');
    assert.deepEqual(
      validate(loadJsonDocument('record.json', root), schema),
      [],
    );

    writeFileSync(join(root, 'record.json'), '9007199254740991.4');
    const document = loadJsonDocument('record.json', root);
    const integerErrors = validate(document, schema);
    assert.ok(
      integerErrors.some((error) => error.includes('expected type "integer"')),
    );
    assert.ok(
      validate(document, maximumSchema).some((error) =>
        error.includes('> maximum'),
      ),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('vendored-node manifest includes provisional decision schema data', () => {
  const managedFiles = new Set(
    buildHelperRuntimeManifest({
      profile: 'vendored-node',
      targetRoot: REPO_ROOT,
    }).profiles['vendored-node'].managedFiles.map((file) => file.targetPath),
  );
  for (const file of [
    'schemas/provisional-decision-record.schema.json',
    'fixtures/schemas/provisional-decision-record.valid.json',
    'fixtures/schemas/provisional-decision-record.invalid.json',
  ]) {
    assert.ok(managedFiles.has(file), `vendored-node manifest omits ${file}`);
  }
});

// ---------------------------------------------------------------------------
// Fixture validation — valid fixtures must pass, invalid must fail
// ---------------------------------------------------------------------------

test('claim-marker valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/claim-marker.schema.json',
    'fixtures/schemas/claim-marker.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('claim-marker invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/claim-marker.schema.json',
    'fixtures/schemas/claim-marker.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('provisional-decision-record schema uses only supported keywords', () => {
  const schema = loadJson('schemas/provisional-decision-record.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('provisional-decision-record valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/provisional-decision-record.schema.json',
    'fixtures/schemas/provisional-decision-record.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('provisional-decision-record invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/provisional-decision-record.schema.json',
    'fixtures/schemas/provisional-decision-record.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('provisional-decision-record schema accepts every event variant', () => {
  const schema = loadJson('schemas/provisional-decision-record.schema.json');
  const variants = [
    'selected',
    'work-started',
    'work-completed',
    'confirmed',
    'rework-requested',
    'rework-authored',
  ];
  for (const type of variants) {
    const errors = validate(
      buildProvisionalDecisionRecord(provisionalDecisionEvent(type)),
      schema,
    );
    assert.deepEqual(errors, [], `${type}: ${errors.join('; ')}`);
  }
});

test('provisional-decision-record schema rejects URLs without a hostname', () => {
  const schema = loadJson('schemas/provisional-decision-record.schema.json');
  const invalidations: [string, string, (record: JsonRecord) => void][] = [
    [
      'evidence reference',
      'selected',
      (record) => {
        (record.evidenceReferences as string[])[0] = 'https://@/x';
      },
    ],
    [
      'plan reference',
      'work-started',
      (record) => {
        (record.event as JsonRecord).planReference = 'https://@/x';
      },
    ],
    [
      'merged pull request reference',
      'work-completed',
      (record) => {
        ((record.event as JsonRecord).result as JsonRecord).reference =
          'https://@/x';
      },
    ],
    [
      'other completion reference',
      'work-completed',
      (record) => {
        (record.event as JsonRecord).result = {
          kind: 'other',
          reference: 'https://@/x',
          verifiedAt: '2026-10-20T00:00:00Z',
        };
      },
    ],
    [
      'confirmation comment URL',
      'confirmed',
      (record) => {
        ((record.event as JsonRecord).confirmation as JsonRecord).commentUrl =
          'https://@/x';
      },
    ],
    [
      'rework request comment URL',
      'rework-requested',
      (record) => {
        ((record.event as JsonRecord).reworkRequest as JsonRecord).commentUrl =
          'https://@/x';
      },
    ],
    [
      'rework roadmap URL',
      'rework-authored',
      (record) => {
        ((record.event as JsonRecord).reworkRoadmap as JsonRecord).url =
          'https://@/x';
      },
    ],
  ];

  for (const [name, type, mutateRecord] of invalidations) {
    const record = buildProvisionalDecisionRecord(
      provisionalDecisionEvent(type),
    );
    mutateRecord(record);
    assert.ok(
      validate(record, schema).length > 0,
      `Expected ${name} with an empty hostname to fail`,
    );
  }
});

test('provisional-decision-record schema accepts other completion evidence', () => {
  const schema = loadJson('schemas/provisional-decision-record.schema.json');
  const event = provisionalDecisionEvent('work-completed');
  event.result = {
    kind: 'other',
    reference: PROVISIONAL_EVIDENCE_URL,
    verifiedAt: '2026-10-20T00:00:00Z',
  };
  assert.deepEqual(validate(buildProvisionalDecisionRecord(event), schema), []);
});

test('provisional-decision-record schema rejects malformed and unsafe data', () => {
  const schema = loadJson('schemas/provisional-decision-record.schema.json');
  const invalidations: [string, (record: JsonRecord) => void][] = [
    [
      'unknown envelope field',
      (record) => {
        record.untrusted = true;
      },
    ],
    [
      'missing selection field',
      (record) => {
        delete (record.event as JsonRecord).selectedOption;
      },
    ],
    [
      'missing decision question',
      (record) => {
        delete (record.event as JsonRecord).question;
      },
    ],
    [
      'missing selected option requirement fit',
      (record) => {
        delete ((record.event as JsonRecord).selectedOption as JsonRecord)
          .requirementFit;
      },
    ],
    [
      'missing alternative rejection reason',
      (record) => {
        const event = record.event as JsonRecord;
        const alternative = (event.feasibleAlternatives as JsonRecord[])[0];
        delete alternative.rejectionReason;
      },
    ],
    [
      'merged pull request without a head commit',
      (record) => {
        record.event = provisionalDecisionEvent('work-completed');
        const result = (record.event as JsonRecord).result as JsonRecord;
        delete result.headSha;
      },
    ],
    [
      'merged pull request without a merge commit',
      (record) => {
        record.event = provisionalDecisionEvent('work-completed');
        const result = (record.event as JsonRecord).result as JsonRecord;
        delete result.mergeCommitSha;
      },
    ],
    [
      'malformed repository reference',
      (record) => {
        (record.source as JsonRecord).repository = 'not a repository';
      },
    ],
    [
      'malformed evidence reference',
      (record) => {
        (record.evidenceReferences as string[])[0] = 'issue #4519';
      },
    ],
    [
      'issue number above the safe-integer boundary',
      (record) => {
        (record.source as JsonRecord).issueNumber = Number.MAX_SAFE_INTEGER + 1;
      },
    ],
    [
      'generation above the safe-integer boundary',
      (record) => {
        record.bundleGeneration = Number.MAX_SAFE_INTEGER + 1;
      },
    ],
  ];

  for (const [name, mutate] of invalidations) {
    const instance = buildProvisionalDecisionRecord(
      provisionalDecisionEvent('selected'),
    );
    mutate(instance);
    assert.ok(
      validate(instance, schema).length > 0,
      `Expected ${name} to fail`,
    );
  }
});

test('provisional-decision-record schema accepts the safe-integer boundary', () => {
  const schema = loadJson('schemas/provisional-decision-record.schema.json');
  const instance = buildProvisionalDecisionRecord(
    provisionalDecisionEvent('selected'),
  );
  instance.bundleGeneration = Number.MAX_SAFE_INTEGER;
  assert.deepEqual(validate(instance, schema), []);
});

test('forced-handoff-marker valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/forced-handoff-marker.schema.json',
    'fixtures/schemas/forced-handoff-marker.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('forced-handoff-marker invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/forced-handoff-marker.schema.json',
    'fixtures/schemas/forced-handoff-marker.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('live-status-digest valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/live-status-digest.schema.json',
    'fixtures/schemas/live-status-digest.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('live-status-digest invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/live-status-digest.schema.json',
    'fixtures/schemas/live-status-digest.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('advisory-wait-state valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/advisory-wait-state.schema.json',
    'fixtures/schemas/advisory-wait-state.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('advisory-wait-state invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/advisory-wait-state.schema.json',
    'fixtures/schemas/advisory-wait-state.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('idd-merge-execute valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/idd-merge-execute.schema.json',
    'fixtures/schemas/idd-merge-execute.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('idd-merge-execute invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/idd-merge-execute.schema.json',
    'fixtures/schemas/idd-merge-execute.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('pre-merge-readiness valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/pre-merge-readiness.schema.json',
    'fixtures/schemas/pre-merge-readiness.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('pre-merge-readiness invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/pre-merge-readiness.schema.json',
    'fixtures/schemas/pre-merge-readiness.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('pre-merge-readiness valid fixture accepts fractional timestamp evidence', () => {
  const schema = loadJson('schemas/pre-merge-readiness.schema.json');
  const fixture = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/pre-merge-readiness.valid.json')),
  );
  fixture.reviewCurrency.watermark.maxActivityUpdatedAt =
    '2026-05-11T23:56:00.100Z';
  fixture.reviewCurrency.watermark.latestCiCompletedAt =
    '2026-05-11T23:57:00.200Z';
  fixture.reviewCurrency.watermark.createdAt = '2026-05-11T23:58:00.300Z';
  fixture.reviewCurrency.live.maxActivityUpdatedAt = '2026-05-11T23:56:00.400Z';
  fixture.reviewCurrency.live.latestCiCompletedAt = '2026-05-11T23:57:00.500Z';
  fixture.reviewCurrency.live.latestPassingCiCompletedAt =
    '2026-05-11T23:57:00.600Z';
  fixture.advisoryWait.earliestSameHeadAt = '2026-05-11T23:59:00.700Z';
  fixture.ci.checks[0].completedAt = '2026-05-11T23:57:00.800Z';
  fixture.claim.activeClaim.createdAt = '2026-05-11T23:20:00.900Z';

  const errors = validate(fixture, schema);
  assert.deepEqual(errors, []);
});

test('pre-merge-readiness valid fixture accepts activation-nonce-mismatch claim reason', () => {
  const schema = loadJson('schemas/pre-merge-readiness.schema.json');
  const fixture = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/pre-merge-readiness.valid.json')),
  );
  // Mirrors summarizeClaimValidation's fifth `reason` outcome (only
  // reachable when both expectedClaimId and expectedNonce are supplied —
  // see tests/pre-merge-readiness.test.mts's "mismatched nonce routes to
  // the contested/stop path" for the functional coverage of the value
  // itself). This test is schema-acceptance only: the enum previously
  // listed just four values and rejected this one (#1873).
  fixture.claim.reason = 'activation-nonce-mismatch';
  fixture.claim.matchesExpectedClaim = false;
  fixture.claim.claimLost = true;

  const errors = validate(fixture, schema);
  assert.deepEqual(errors, []);
});

test('pre-merge-readiness count fields require non-negative integers', () => {
  const schema = loadJson('schemas/pre-merge-readiness.schema.json');
  const fixture = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/pre-merge-readiness.valid.json')),
  );
  fixture.reviewCurrency.watermark.totalItemCount = 1.5;
  fixture.reviewCurrency.live.counts.comments = -1;
  fixture.threads.unresolvedCount = 2.25;
  fixture.unrepliedComments.count = -1;
  fixture.reviewerStates.requiredApprovingReviewCount = 0.5;
  fixture.advisoryWait.sameHeadMarkerCount = -1;
  fixture.ci.requiredCheckCount = 3.5;

  const errors = validate(fixture, schema);
  assert.ok(
    errors.length > 0,
    'Expected fractional or negative counts to fail validation',
  );
});

test('integer validation reports non-integer numbers explicitly', () => {
  const errors = validate(1.5, { type: 'integer' });
  assert.deepEqual(errors, [
    '$: expected type "integer", got non-integer number 1.5',
  ]);
});

test('policy valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/policy.schema.json',
    'fixtures/schemas/policy.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('policy schema accepts every critiqueLoop.delegate mode (#2324)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const mode of ['fallback', 'combined', 'on-success', 'never']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = {
      ...instance.critiqueLoop,
      delegate: { command: 'coderabbit review --plain', mode },
    };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected mode ${mode} to validate`,
    );
  }
});

test('policy schema rejects a critiqueLoop.delegate mode outside the enum (#2324)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    ...instance.critiqueLoop,
    delegate: { command: 'coderabbit review --plain', mode: 'on-failure' },
  };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an unlisted delegate mode to be rejected',
  );
});

test('policy schema accepts critiqueLoop.e10MaxPasses as a positive integer (#3943)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const e10MaxPasses of [1, 2, 5]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, e10MaxPasses };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected e10MaxPasses ${e10MaxPasses} to validate`,
    );
  }
});

test('policy schema rejects a non-positive or non-integer critiqueLoop.e10MaxPasses (#3943)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const e10MaxPasses of [0, -1, 1.5, '2']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, e10MaxPasses };
    assert.ok(
      validate(instance, schema).length > 0,
      `expected e10MaxPasses ${String(e10MaxPasses)} to be rejected`,
    );
  }
});

test('policy schema accepts critiqueLoop.e10SkipOnAdvisoryConvergence booleans (#4760)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const e10SkipOnAdvisoryConvergence of [true, false]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = {
      ...instance.critiqueLoop,
      e10SkipOnAdvisoryConvergence,
    };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected e10SkipOnAdvisoryConvergence ${e10SkipOnAdvisoryConvergence} to validate`,
    );
  }
});

test('policy schema rejects non-booleans for critiqueLoop.e10SkipOnAdvisoryConvergence (#4760)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const e10SkipOnAdvisoryConvergence of ['true', 1, null]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = {
      ...instance.critiqueLoop,
      e10SkipOnAdvisoryConvergence,
    };
    assert.ok(
      validate(instance, schema).length > 0,
      `expected e10SkipOnAdvisoryConvergence ${String(e10SkipOnAdvisoryConvergence)} to be rejected`,
    );
  }
});

test('policy schema accepts every critiqueLoop.deferByUrgency value (#3311)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const deferByUrgency of [
    'off',
    'low',
    'low-and-medium',
    'severity-tiered',
  ]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, deferByUrgency };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected deferByUrgency ${deferByUrgency} to validate`,
    );
  }
});

test('policy schema rejects a critiqueLoop.deferByUrgency value outside the enum (#3311)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = { ...instance.critiqueLoop, deferByUrgency: 'high' };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an unlisted deferByUrgency value to be rejected',
  );
});

test('policy schema accepts every critiqueLoop.triageRecord value (#4185)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const triageRecord of ['off', 'record', 'enforce']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, triageRecord };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected triageRecord ${triageRecord} to validate`,
    );
  }
});

test('policy schema rejects a critiqueLoop.triageRecord value outside the enum (#4185)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = { ...instance.critiqueLoop, triageRecord: 'on' };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an unlisted triageRecord value to be rejected',
  );
});

test('policy schema defines critiqueLoop.triageRecord as a three-value string enum with its default in words (#4185)', () => {
  const schema = loadJson('schemas/policy.schema.json') as {
    properties: {
      critiqueLoop: {
        properties: {
          triageRecord: {
            type?: string;
            enum?: unknown[];
            description: string;
          };
        };
      };
    };
  };
  const property = schema.properties.critiqueLoop.properties.triageRecord;
  assert.equal(property.type, 'string');
  assert.deepEqual(property.enum, ['off', 'record', 'enforce']);
  assert.ok(
    property.description.includes('defaults to `record`'),
    'expected the description to state the default in words',
  );
  // validate-schemas rejects the `default` keyword, so the default lives
  // in the description only.
  assert.equal('default' in property, false);
});

test('policy schema accepts critiqueLoop.deferNeedsDecision on and off (#3777)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const deferNeedsDecision of ['on', 'off']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, deferNeedsDecision };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected deferNeedsDecision ${deferNeedsDecision} to validate`,
    );
  }
});

test('policy schema rejects a critiqueLoop.deferNeedsDecision value outside the enum (#3777)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const deferNeedsDecision of ['ON', 'maybe', false]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, deferNeedsDecision };
    assert.ok(
      validate(instance, schema).length > 0,
      `expected deferNeedsDecision ${JSON.stringify(deferNeedsDecision)} to be rejected`,
    );
  }
});

test('policy schema defines critiqueLoop.deferNeedsDecision as a two-value string enum with its default in words (#3777)', () => {
  const schema = loadJson('schemas/policy.schema.json') as {
    properties: {
      critiqueLoop: {
        properties: {
          deferNeedsDecision: {
            type?: string;
            enum?: unknown[];
            description: string;
          };
        };
      };
    };
  };
  const property = schema.properties.critiqueLoop.properties.deferNeedsDecision;
  assert.equal(property.type, 'string');
  assert.deepEqual(property.enum, ['on', 'off']);
  assert.ok(
    property.description.includes('defaults to "on"'),
    'expected the description to state the default in words',
  );
  // validate-schemas rejects the `default` keyword, so the default lives
  // in the description only.
  assert.equal('default' in property, false);
});

test('policy schema accepts critiqueLoop.deferRelaxAtRounds arrays of positive integers (#3796)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const deferRelaxAtRounds of [[4, 7], [3]]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, deferRelaxAtRounds };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected deferRelaxAtRounds ${JSON.stringify(deferRelaxAtRounds)} to validate`,
    );
  }
});

test('policy schema rejects an invalid critiqueLoop.deferRelaxAtRounds value (#3796)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const deferRelaxAtRounds of [[], [0], [1.5], ['4'], 4]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, deferRelaxAtRounds };
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((error) =>
        error.includes('$.critiqueLoop.deferRelaxAtRounds'),
      ),
      `expected deferRelaxAtRounds ${JSON.stringify(deferRelaxAtRounds)} to be rejected: ${errors.join('\n')}`,
    );
  }
});

test('policy schema accepts JSON null for critiqueLoop.deferRelaxAtRounds as the off value and rejects non-array, non-null values (#3796)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    ...instance.critiqueLoop,
    deferRelaxAtRounds: null,
  };
  assert.equal(
    validate(instance, schema).some((error) =>
      error.includes('$.critiqueLoop.deferRelaxAtRounds'),
    ),
    false,
    'JSON null must validate as the explicit off value',
  );
  for (const deferRelaxAtRounds of ['4', 4, [0]]) {
    instance.critiqueLoop = { ...instance.critiqueLoop, deferRelaxAtRounds };
    assert.ok(
      validate(instance, schema).some((error) =>
        error.includes('$.critiqueLoop.deferRelaxAtRounds'),
      ),
      `expected deferRelaxAtRounds ${JSON.stringify(deferRelaxAtRounds)} to be rejected`,
    );
  }
});

test('policy schema defines critiqueLoop.deferRelaxAtRounds as an array or null, with its default and off value in words (#3796)', () => {
  const schema = loadJson('schemas/policy.schema.json') as {
    properties: {
      critiqueLoop: {
        properties: {
          deferRelaxAtRounds: {
            type?: string;
            minItems?: number;
            items?: { type?: string; minimum?: number };
            description: string;
          };
        };
      };
    };
  };
  const property = schema.properties.critiqueLoop.properties.deferRelaxAtRounds;
  assert.deepEqual(property.type, ['array', 'null']);
  assert.equal(property.minItems, 1);
  assert.equal(property.items?.type, 'integer');
  assert.equal(property.items?.minimum, 1);
  // The schema cannot express "at most two, strictly ascending", so the
  // description says the helper enforces it and states the default in words.
  const description = property.description.replace(/\s+/g, ' ');
  assert.ok(
    description.includes('JSON `null` turns the gradient off'),
    'expected the description to state the off value in words',
  );
  assert.ok(
    description.includes('the helper enforces it'),
    'expected the description to name the helper as the enforcer',
  );
  // validate-schemas rejects the `default` and `maxItems` keywords.
  assert.equal('default' in property, false);
  assert.equal('maxItems' in property, false);
});

test('policy schema accepts the worktreeGuard opt-in object', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.worktreeGuard = { enabled: true, branchPatterns: ['issue/*'] };
  assert.deepEqual(validate(instance, schema), []);
});

test('policy schema treats missing worktreeGuard as advisory-only default', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  delete instance.worktreeGuard;
  assert.deepEqual(validate(instance, schema), []);
});

test('policy schema rejects an unknown worktreeGuard subkey', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.worktreeGuard = { enabled: true, bogus: 1 };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an unknown worktreeGuard subkey to be rejected',
  );
});

test('policy schema accepts the upstreamEscalation opt-in object', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.upstreamEscalation = { enabled: true };
  assert.deepEqual(validate(instance, schema), []);
});

test('policy schema treats missing upstreamEscalation as disabled by default', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  delete instance.upstreamEscalation;
  assert.deepEqual(validate(instance, schema), []);
});

test('policy schema rejects an unknown upstreamEscalation subkey', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.upstreamEscalation = { enabled: true, bogus: 1 };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an unknown upstreamEscalation subkey to be rejected',
  );
});

test('policy schema accepts the mergeGate.soloCodeownerAdminFallback opt-in object (#1521)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.mergeGate = { soloCodeownerAdminFallback: 'hold-and-report' };
  assert.deepEqual(validate(instance, schema), []);
});

// --- #1572: advisoryWait.recoveryCycleCap / advisoryWait.terminalWindow ---

test('policy schema accepts advisoryWait.recoveryCycleCap and advisoryWait.terminalWindow', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  ) as PolicyFixture;
  instance.advisoryWait = {
    ...instance.advisoryWait,
    recoveryCycleCap: 3,
    terminalWindow: 'PT8H',
  };
  assert.deepEqual(validate(instance, schema), []);
});

test('policy schema rejects a non-positive-integer advisoryWait.recoveryCycleCap', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  ) as PolicyFixture;
  instance.advisoryWait = { ...instance.advisoryWait, recoveryCycleCap: 0 };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected a zero recoveryCycleCap to be rejected',
  );
});

test('policy schema rejects a malformed advisoryWait.terminalWindow duration', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  ) as PolicyFixture;
  instance.advisoryWait = {
    ...instance.advisoryWait,
    terminalWindow: 'not-a-duration',
  };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected a malformed terminalWindow to be rejected',
  );
});

test('policy schema accepts advisoryWait.firstFixPushSecondaryWait as a whole-minute duration (#5303)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  ) as PolicyFixture;
  instance.advisoryWait = {
    ...instance.advisoryWait,
    firstFixPushSecondaryWait: 'PT5M',
  };
  assert.deepEqual(validate(instance, schema), []);
});

test('policy schema rejects a malformed advisoryWait.firstFixPushSecondaryWait duration (#5303)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  ) as PolicyFixture;
  instance.advisoryWait = {
    ...instance.advisoryWait,
    firstFixPushSecondaryWait: 'not-a-duration',
  };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected a malformed firstFixPushSecondaryWait to be rejected',
  );
});

test('policy schema accepts positive critiqueLoop.subagentWaitCeiling durations (#3542)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  for (const subagentWaitCeiling of ['PT20M', 'P1DT2H']) {
    instance.critiqueLoop = {
      ...instance.critiqueLoop,
      subagentWaitCeiling,
    };
    assert.deepEqual(validate(instance, schema), []);
  }
});

test('policy schema rejects non-positive or malformed critiqueLoop.subagentWaitCeiling durations (#3542)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  for (const subagentWaitCeiling of ['PT0S', 'not-a-duration']) {
    instance.critiqueLoop = {
      ...instance.critiqueLoop,
      subagentWaitCeiling,
    };
    assert.ok(
      validate(instance, schema).length > 0,
      `expected ${subagentWaitCeiling} to be rejected`,
    );
  }
});

// --- #1572: advisory-wait-state.schema.json's copilotRecovery object ------

test('advisory-wait-state schema accepts a NOT_TERMINAL copilotRecovery object alongside the base fixture', () => {
  const schema = loadJson('schemas/advisory-wait-state.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/advisory-wait-state.valid.json')),
  );
  instance.copilotRecovery = {
    cap: 2,
    completedCycleCount: 0,
    remainingBudget: 2,
    capExhausted: false,
    terminalWindowMinutes: 720,
    clockAnchor: '',
    elapsedMinutes: 0,
    windowElapsed: false,
    activeClaimProvided: false,
    state: 'NOT_TERMINAL',
    reason: 'active-claim-not-provided',
  };
  assert.deepEqual(validate(instance, schema), []);
});

test('advisory-wait-state schema accepts a COPILOT_UNAVAILABLE copilotRecovery object', () => {
  const schema = loadJson('schemas/advisory-wait-state.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/advisory-wait-state.valid.json')),
  );
  instance.copilotRecovery = {
    cap: 2,
    completedCycleCount: 2,
    remainingBudget: 0,
    capExhausted: true,
    terminalWindowMinutes: 720,
    clockAnchor: '2026-05-11T00:00:00Z',
    elapsedMinutes: 1020,
    windowElapsed: true,
    activeClaimProvided: true,
    state: 'COPILOT_UNAVAILABLE',
    reason:
      'recovery-cap-exhausted-and-terminal-window-elapsed-and-no-current-head-review',
  };
  assert.deepEqual(validate(instance, schema), []);
});

test('advisory-wait-state schema rejects an incomplete or malformed copilotRecovery object', () => {
  const schema = loadJson('schemas/advisory-wait-state.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/advisory-wait-state.valid.json')),
  );
  instance.copilotRecovery = {
    cap: 2,
    completedCycleCount: 0,
    // remainingBudget deliberately omitted -- a required nested field.
    capExhausted: false,
    terminalWindowMinutes: 720,
    clockAnchor: '',
    elapsedMinutes: 0,
    windowElapsed: false,
    activeClaimProvided: false,
    state: 'NOT_TERMINAL',
    reason: 'active-claim-not-provided',
  };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected a copilotRecovery object missing remainingBudget to be rejected',
  );

  instance.copilotRecovery = {
    cap: 2,
    completedCycleCount: 0,
    remainingBudget: 2,
    capExhausted: false,
    terminalWindowMinutes: 720,
    clockAnchor: '',
    elapsedMinutes: 0,
    windowElapsed: false,
    activeClaimProvided: false,
    state: 'SOMEHOW_SATISFIED', // not in the enum
    reason: 'active-claim-not-provided',
  };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an out-of-enum copilotRecovery.state to be rejected',
  );
});

// --- #1571: advisory-wait-state.schema.json's staleRequestRecovery object -

test('advisory-wait-state schema accepts each staleRequestRecovery.action value', () => {
  const schema = loadJson('schemas/advisory-wait-state.schema.json');
  for (const action of ['attempt', 'cap-exhausted', 'not-applicable']) {
    const instance = JSON.parse(
      JSON.stringify(
        loadJson('fixtures/schemas/advisory-wait-state.valid.json'),
      ),
    );
    instance.staleRequestRecovery = {
      action,
      reason: 'recovery-attempt-eligible',
    };
    assert.deepEqual(validate(instance, schema), []);
  }
});

test('advisory-wait-state schema rejects an incomplete or malformed staleRequestRecovery object', () => {
  const schema = loadJson('schemas/advisory-wait-state.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/advisory-wait-state.valid.json')),
  );
  instance.staleRequestRecovery = {
    // action deliberately omitted -- a required nested field.
    reason: 'not-pending',
  };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected a staleRequestRecovery object missing action to be rejected',
  );

  instance.staleRequestRecovery = {
    action: 'somehow-eligible', // not in the enum
    reason: 'not-pending',
  };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an out-of-enum staleRequestRecovery.action to be rejected',
  );
});

test('policy schema accepts missing mergeGate (runtime normalization supplies the default) (#1521)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  delete instance.mergeGate;
  assert.deepEqual(validate(instance, schema), []);
});

test('policy schema rejects an unknown mergeGate subkey (#1521)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.mergeGate = {
    soloCodeownerAdminFallback: 'auto-admin-retry',
    bogus: 1,
  };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an unknown mergeGate subkey to be rejected',
  );
});

test('policy schema rejects an invalid mergeGate.soloCodeownerAdminFallback value (#1521)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.mergeGate = { soloCodeownerAdminFallback: 'always-admin' };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected an unrecognized soloCodeownerAdminFallback value to be rejected',
  );
});

// --- #2199: critiqueLoop.delegate --------------------------------------

test('policy schema accepts a critiqueLoop.delegate with command only', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    delegate: { command: 'coderabbit review --plain --type uncommitted' },
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts a critiqueLoop.delegate with explicit combined mode', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    delegate: { command: 'coderabbit review --plain', mode: 'combined' },
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects a critiqueLoop.delegate missing command', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = { delegate: { mode: 'fallback' } };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.critiqueLoop.delegate')),
    errors.join('\n'),
  );
});

test('policy schema rejects a critiqueLoop.delegate with an empty command', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = { delegate: { command: '' } };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.critiqueLoop.delegate.command')),
    errors.join('\n'),
  );
});

test('policy schema rejects a critiqueLoop.delegate with a whitespace-only command (#2207 review)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  // A whitespace-only command can never run anything actionable; the `\S`
  // pattern rejects it at validation time the same way
  // worktreeGuard.branchPatterns does, instead of silently accepting a
  // non-actionable delegate.
  instance.critiqueLoop = { delegate: { command: '   ' } };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.critiqueLoop.delegate.command')),
    errors.join('\n'),
  );
});

test('policy schema rejects an unrecognized critiqueLoop.delegate.mode', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    delegate: { command: 'coderabbit review --plain', mode: 'always' },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.critiqueLoop.delegate.mode')),
    errors.join('\n'),
  );
});

test('policy schema rejects an unknown critiqueLoop.delegate subkey', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    delegate: { command: 'coderabbit review --plain', bogus: 1 },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.critiqueLoop.delegate')),
    errors.join('\n'),
  );
});

test('policy schema treats missing critiqueLoop.delegate as the fail-safe default', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  delete instance.critiqueLoop;
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts critiqueLoop.delegate JSON null as the local disable sentinel (#2257)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = { delegate: null };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

// --- #2678: critiqueLoop.telemetryHook ----------------------------------

test('policy schema accepts a critiqueLoop.telemetryHook with command only (#2678)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    telemetryHook: { command: 'notify-critique-telemetry --json' },
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects a critiqueLoop.telemetryHook missing command (#2678)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = { telemetryHook: {} };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.critiqueLoop.telemetryHook')),
    errors.join('\n'),
  );
});

test('policy schema rejects a critiqueLoop.telemetryHook with an empty command (#2678)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = { telemetryHook: { command: '' } };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) =>
      error.includes('$.critiqueLoop.telemetryHook.command'),
    ),
    errors.join('\n'),
  );
});

test('policy schema rejects a critiqueLoop.telemetryHook with a whitespace-only command (#2678)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  // Same rationale as delegate.command above: a whitespace-only command can
  // never run anything actionable.
  instance.critiqueLoop = { telemetryHook: { command: '   ' } };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) =>
      error.includes('$.critiqueLoop.telemetryHook.command'),
    ),
    errors.join('\n'),
  );
});

test('policy schema rejects an unknown critiqueLoop.telemetryHook subkey (#2678)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    telemetryHook: { command: 'notify-critique-telemetry', bogus: 1 },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.critiqueLoop.telemetryHook')),
    errors.join('\n'),
  );
});

test('policy schema treats a missing critiqueLoop.telemetryHook as the fail-safe default (#2678)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  delete instance.critiqueLoop.telemetryHook;
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts critiqueLoop.telemetryHook JSON null as the local disable sentinel (#2678)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = { ...instance.critiqueLoop, telemetryHook: null };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects a whitespace-only branchPatterns entry', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  // A whitespace-only glob can never match a branch; the runtime already
  // trims it away and falls back to the defaults, so the `\S` pattern
  // rejects it at validation time instead of letting it pass silently.
  instance.worktreeGuard = { enabled: true, branchPatterns: ['   '] };
  assert.ok(
    validate(instance, schema).length > 0,
    'expected a whitespace-only branchPatterns entry to be rejected',
  );
});

test('policy schema accepts non-whitespace branchPatterns globs', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.worktreeGuard = {
    enabled: true,
    branchPatterns: ['issue/*', 'roadmap-audit/*'],
  };
  assert.deepEqual(validate(instance, schema), []);
});

test('policy schema accepts missing helperRuntime as instructions-only fallback', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  delete instance.helperRuntime;
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts explicit issue-author approval opt-out', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.skipIssueAuthorApprovalGate = true;
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects non-boolean issue-author approval opt-out', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.skipIssueAuthorApprovalGate = 'true';
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.skipIssueAuthorApprovalGate')),
    errors.join('\n'),
  );
});

test('policy schema accepts every issueScope value including roadmap-first', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const issueScope of ['roadmap', 'roadmap-first', 'orphan-first']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.issueScope = issueScope;
    const errors = validate(instance, schema);
    assert.deepEqual(errors, [], `${issueScope}: ${JSON.stringify(errors)}`);
  }
});

test('policy schema rejects an unknown issueScope value', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueScope = 'roadmap-only';
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.issueScope')),
    errors.join('\n'),
  );
});

test('policy schema accepts authoringLanguage match-source and representative language tags', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const authoringLanguage of [
    'match-source',
    'en',
    'ja',
    'fr',
    'zh-Hans',
    'pt-BR',
  ]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.authoringLanguage = authoringLanguage;
    const errors = validate(instance, schema);
    assert.deepEqual(
      errors,
      [],
      `${authoringLanguage}: ${JSON.stringify(errors)}`,
    );
  }
});

test('policy schema rejects a malformed or case-invalid authoringLanguage value', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const authoringLanguage of ['EN', 'MATCH-SOURCE', 'en_US', 'e', '']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.authoringLanguage = authoringLanguage;
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((error) => error.includes('$.authoringLanguage')),
      `${authoringLanguage}: ${errors.join('\n')}`,
    );
  }
});

test('policy schema accepts advisoryWait.convergenceScope values', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const convergenceScope of ['all-prs', 'idd-claimed']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    ) as PolicyFixture;
    instance.advisoryWait.convergenceScope = convergenceScope;
    const errors = validate(instance, schema);
    assert.deepEqual(
      errors,
      [],
      `${convergenceScope}: ${JSON.stringify(errors)}`,
    );
  }
});

test('policy schema rejects an unknown advisoryWait.convergenceScope value', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  ) as PolicyFixture;
  instance.advisoryWait.convergenceScope = 'linked-issues';
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.advisoryWait.convergenceScope')),
    errors.join('\n'),
  );
});

test('policy schema accepts an in-range autopilotSuitability floor', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const floor of [1, 2, 3, 4, 5]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.autopilotSuitability = { floor };
    const errors = validate(instance, schema);
    assert.deepEqual(errors, [], `floor ${floor}: ${errors.join('\n')}`);
  }
});

test('policy schema accepts autopilotSuitability.enabled and omitted floor', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.autopilotSuitability = { enabled: false };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects an out-of-range autopilotSuitability floor', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const floor of [0, 6]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.autopilotSuitability = { floor };
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((error) => error.includes('$.autopilotSuitability.floor')),
      `floor ${floor} should be rejected: ${errors.join('\n')}`,
    );
  }
});

test('policy schema rejects a non-integer autopilotSuitability floor', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.autopilotSuitability = { floor: '3' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.autopilotSuitability.floor')),
    errors.join('\n'),
  );
});

test('policy schema rejects unknown keys inside autopilotSuitability', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.autopilotSuitability = { floor: 3, weight: 2 };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('additional property "weight"')),
    errors.join('\n'),
  );
});

test('policy schema accepts autopilotSuitability.effortL allow and refuse (#4192)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const effortL of ['allow', 'refuse']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.autopilotSuitability = { effortL };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected effortL ${effortL} to validate`,
    );
  }
});

test('policy schema rejects an autopilotSuitability.effortL value outside the enum (#4192)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.autopilotSuitability = { effortL: 'deny' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.autopilotSuitability.effortL')),
    errors.join('\n'),
  );
});

test('policy schema defines autopilotSuitability.effortL as a two-value string enum with its default in words (#4192)', () => {
  const schema = loadJson('schemas/policy.schema.json') as {
    properties: {
      autopilotSuitability: {
        properties: {
          effortL: {
            type?: string;
            enum?: unknown[];
            description: string;
          };
        };
      };
    };
  };
  const property = schema.properties.autopilotSuitability.properties.effortL;
  assert.equal(property.type, 'string');
  assert.deepEqual(property.enum, ['allow', 'refuse']);
  assert.ok(
    property.description.includes('defaults to "allow"'),
    'expected the description to state the default in words',
  );
  // validate-schemas rejects the `default` keyword, so the default lives
  // in the description only.
  assert.equal('default' in property, false);
});

test('policy schema accepts githubApi telemetry and rejects a bad record bound', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const accepted = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  accepted.githubApi = {
    telemetry: { enabled: true, maxRecords: 3, path: '/tmp/x' },
  };
  assert.deepEqual(validate(accepted, schema), []);

  const rejected = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  rejected.githubApi = { telemetry: { enabled: true, maxRecords: 0 } };
  const errors = validate(rejected, schema);
  assert.ok(
    errors.some((error) => error.includes('$.githubApi.telemetry.maxRecords')),
    errors.join('\n'),
  );
});

test('policy schema accepts githubApi loadControl and rejects bad bounds', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const accepted = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  accepted.githubApi = {
    loadControl: { enabled: true, maxConcurrent: 8, maxWait: 'PT30S' },
  };
  assert.deepEqual(validate(accepted, schema), []);

  for (const [key, value] of [
    ['maxConcurrent', 0],
    ['maxConcurrent', 1.5],
    ['maxWait', 'P0D'],
    ['maxWait', 'soon'],
  ] as const) {
    const rejected = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    rejected.githubApi = { loadControl: { [key]: value } };
    const errors = validate(rejected, schema);
    assert.ok(
      errors.some((error) => error.includes(`$.githubApi.loadControl.${key}`)),
      `${key}=${String(value)}: ${errors.join('\n')}`,
    );
  }
  const unknown = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  unknown.githubApi = { loadControl: { directory: '/tmp/x' } };
  assert.ok(
    validate(unknown, schema).some((error) =>
      error.includes('additional property "directory"'),
    ),
  );
});

test('policy schema accepts localExec.admission and rejects a bad backend (#4427)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const accepted = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  accepted.localExec = {
    admission: {
      enabled: false,
      maxConcurrent: 2,
      maxWait: 'PT6H',
      backend: 'flock',
      pueueGroup: 'idd-validate',
      testCommand: 'pnpm run test:scripts',
    },
  };
  assert.deepEqual(validate(accepted, schema), []);

  const rejected = JSON.parse(JSON.stringify(accepted));
  rejected.localExec.admission.backend = 'docker';
  assert.ok(
    validate(rejected, schema).some((error) =>
      error.includes('$.localExec.admission.backend'),
    ),
  );

  const unknown = JSON.parse(JSON.stringify(accepted));
  unknown.localExec.admission = { directory: '/tmp/x' };
  assert.ok(
    validate(unknown, schema).some((error) =>
      error.includes('additional property "directory"'),
    ),
  );
});

test('user-global config schema rejects localExec at the top level and in overrides (#4427)', () => {
  const schema = loadJson('schemas/user-global-config.schema.json');
  const context = {
    root: REPO_ROOT,
    schemaPath: 'schemas/user-global-config.schema.json',
  };
  const valid = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/user-global-config.valid.json')),
  );
  assert.deepEqual(validate(valid, schema, '$', context), []);

  const topLevel = JSON.parse(JSON.stringify(valid));
  topLevel.localExec = { admission: { enabled: false } };
  assert.ok(
    validate(topLevel, schema, '$', context).some((error) =>
      error.includes('additional property "localExec"'),
    ),
  );

  const overridden = JSON.parse(JSON.stringify(valid));
  overridden.overrides = [
    {
      match: { repo: 'owner/repo' },
      config: { localExec: { admission: { enabled: false } } },
    },
  ];
  assert.ok(
    validate(overridden, schema, '$', context).some((error) =>
      error.includes('localExec'),
    ),
  );
});

// #3626: the schema, `normalizePolicyConfig` and the helper docs give one
// answer for a blank telemetry path: it counts as unset and uses the default
// file, so the schema must not reject the empty string that the normalizer
// and the docs accept.
for (const [label, blank] of [
  ['an empty string', ''],
  ['a whitespace-only string', '   '],
  ['a tab and newline', '\t\n'],
] as const) {
  test(`policy schema accepts ${label} as a githubApi.telemetry.path`, () => {
    const schema = loadJson('schemas/policy.schema.json');
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.githubApi = { telemetry: { enabled: true, path: blank } };
    assert.deepEqual(validate(instance, schema), []);
  });
}

test('policy schema still rejects a non-string githubApi.telemetry.path', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.githubApi = { telemetry: { enabled: true, path: 5 } };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.githubApi.telemetry.path')),
    errors.join('\n'),
  );
});

test('policy schema accepts a discover.legacyRoots array of issue numbers', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.discover.legacyRoots = [12, 345, 6789];
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects an empty discover.legacyRoots array', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.discover.legacyRoots = [];
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.discover.legacyRoots')),
    errors.join('\n'),
  );
});

test('policy schema rejects a discover.legacyRoots entry below the minimum', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const badEntry of [0, -1]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.discover.legacyRoots = [badEntry];
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((error) => error.includes('$.discover.legacyRoots[0]')),
      `entry ${badEntry} should be rejected: ${errors.join('\n')}`,
    );
  }
});

test('policy schema rejects a non-integer discover.legacyRoots entry', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.discover.legacyRoots = [1.5];
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.discover.legacyRoots[0]')),
    errors.join('\n'),
  );
});

test('policy schema accepts x-* extension keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance['x-local-note'] = 'opt-in';
  instance['x-local-flags'] = {
    dryRun: true,
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects unknown non x-* top-level keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.localNote = 'opt-in';
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('additional property "localNote"')),
    errors.join('\n'),
  );
});

test('validate reports invalid patternProperties regex without throwing', () => {
  const schema = {
    type: 'object',
    patternProperties: {
      '[invalid': {
        type: 'string',
      },
    },
    additionalProperties: false,
  };
  const errors = validate({ sample: 'value' }, schema);
  assert.ok(
    errors.some((error) =>
      error.includes('invalid patternProperties regex "[invalid"'),
    ),
    errors.join('\n'),
  );
});

test('validate applies patternProperties even for declared properties', () => {
  const schema = {
    type: 'object',
    properties: {
      foo: {
        type: 'string',
      },
    },
    patternProperties: {
      '^foo$': {
        minLength: 3,
      },
    },
    additionalProperties: false,
  };
  const failing = validate({ foo: 'ab' }, schema);
  assert.ok(
    failing.some((error) => error.includes('$.foo: length 2 < minLength 3')),
    failing.join('\n'),
  );
  const passing = validate({ foo: 'abc' }, schema);
  assert.deepEqual(passing, []);
});

test('policy invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/policy.schema.json',
    'fixtures/schemas/policy.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('phase-graph valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/phase-graph.schema.json',
    'fixtures/schemas/phase-graph.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('phase-graph invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/phase-graph.schema.json',
    'fixtures/schemas/phase-graph.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

// The live instances (phase-graph.json data, the live hearing catalog and
// .github/idd/config.json) and the coverage of every schemas/*.schema.json by a
// valid+invalid fixture pair are enforced by `validate-schemas` (#3751; run by
// `audit:schemas`), not here. The discovery and fixture-validation helpers keep
// their detector cases below and in tests/validate-schemas-cli.test.mts.

test('discoverSchemaCases reports a schema that has no fixtures', () => {
  const dir = mkdtempSync(join(tmpdir(), 'idd-schema-discovery-'));
  try {
    mkdirSync(join(dir, 'schemas'));
    writeFileSync(
      join(dir, 'schemas', 'example.schema.json'),
      '{"type":"object"}',
    );
    const { cases, missing } = discoverSchemaCases(dir);
    assert.equal(cases.length, 0);
    assert.deepEqual(missing, [
      {
        schema: 'schemas/example.schema.json',
        missingFixtures: [
          'fixtures/schemas/example.valid.json',
          'fixtures/schemas/example.invalid.json',
        ],
      },
    ]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkSchemaKeywords accepts supported format: uri', () => {
  assert.deepEqual(checkSchemaKeywords({ type: 'string', format: 'uri' }), []);
});

test('format uri accepts absolute URIs and rejects malformed references', () => {
  const schema = { type: 'string', format: 'uri' };
  for (const value of [
    'https://github.com/kurone-kito/idd-skill/issues/4519',
    'https://example.com/a%20b',
    'https://example.com:',
    'https://example.com:/x',
    'mailto:team@example.com',
    'urn:example:decision',
    'file:///tmp/decision.json',
    'example:opaque-path',
    'https://[2001:db8::1]/decision',
    'https://[v1.example]/decision',
  ]) {
    assert.deepEqual(validate(value, schema), [], value);
  }
  for (const value of [
    'https://@/x',
    'https://:/x',
    'https://example.com:abc/x',
    'https://bad host/x',
    'https://example.com/%zz',
    'https://example.com/[brackets]',
    'https://example.com/?q=[brackets]',
    'https://[not-an-ipv6-address]/x',
    'https://example.com\\evil',
    'https://example.com\\\\evil',
    'https://example.com/\u0001x',
    'https://example.com/é',
    'not a URI',
  ]) {
    const errors = validate(value, schema);
    assert.ok(
      errors.some((error) => error.includes('invalid uri value')),
      `${value}: ${errors.join('; ')}`,
    );
  }
});

test('validate accepts a ["string","null"] union type and rejects other types', () => {
  const schema = { type: ['string', 'null'] };
  assert.deepEqual(validate(null, schema), []);
  assert.deepEqual(validate('activity', schema), []);
  const errors = validate(12345, schema);
  assert.ok(
    errors.some((e) => e.includes('expected type "string|null"')),
    errors.join('\n'),
  );
});

test('policy schema accepts foundation policy namespaces', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects scalar values at forced-handoff object keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.forcedHandoff = 'human-gated';
  instance['forced-handoff'] = 'disabled';
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) =>
      error.includes('$.forcedHandoff: expected type "object"'),
    ),
    errors.join('\n'),
  );
  assert.ok(
    errors.some((error) =>
      error.includes('$.forced-handoff: expected type "object"'),
    ),
    errors.join('\n'),
  );
});

test('policy schema accepts marker trust boolean aliases', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.markerTrustAllowCollaboratorMarkers = true;
  instance.allowCollaboratorMarkers = false;
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects non-positive advisory wait request cap', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.advisoryWait.requestCap = 0;
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.advisoryWait.requestCap')),
    errors.join('\n'),
  );
});

test('policy schema accepts explicit instructions-only helperRuntime', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = { profile: 'instructions-only' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts explicit package-manager helperRuntime', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = { profile: 'package-manager' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts explicit vendored-node helperRuntime', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = { profile: 'vendored-node' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts explicit ephemeral-npx helperRuntime', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = { profile: 'ephemeral-npx' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts explicit user-global helperRuntime with a pinned packageSpec', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = {
    profile: 'user-global',
    packageSpec: 'https://mirror.example/idd-skill.tgz',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts owners-and-maintainers-only approval actors', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.maintainerApprovalActorPolicy = 'owners-and-maintainers-only';
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts all-write-permission approval actors', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.maintainerApprovalActorPolicy = 'all-write-permission-actors';
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects unsupported maintainer approval actor policy', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.maintainerApprovalActorPolicy = 'write-only';
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.maintainerApprovalActorPolicy')),
    errors.join('\n'),
  );
});

test('policy schema preserves legacy maintainerApprovalActors arrays', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.maintainerApprovalActors = ['owner', 'maintainer'];
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects empty legacy maintainerApprovalActors arrays', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.maintainerApprovalActors = [];
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.maintainerApprovalActors')),
    errors.join('\n'),
  );
});

test('policy schema rejects unsupported helperRuntime profiles', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = { profile: 'bun' };
  const errors = validate(instance, schema);
  assert.ok(errors.some((error) => error.includes('$.helperRuntime.profile')));
});

test('policy schema accepts a pinned helperRuntime.packageSpec (idd-skill#1731)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = {
    profile: 'ephemeral-npx',
    packageSpec: 'https://example.com/pinned-idd-skill.tgz',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts each helperRuntime.launcher value (idd-skill#3830)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const launcher of ['auto', 'npx', 'pnpm-dlx']) {
    const instance = loadJson(
      'fixtures/schemas/policy.valid.json',
    ) as PolicyFixture;
    instance.helperRuntime = { profile: 'ephemeral-npx', launcher };
    assert.deepEqual(validate(instance, schema), [], `launcher ${launcher}`);
  }
});

test('policy schema rejects an unsupported helperRuntime.launcher (idd-skill#3830)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const launcher of ['pnpm', 'npm', '', 1]) {
    const instance = loadJson(
      'fixtures/schemas/policy.valid.json',
    ) as PolicyFixture;
    instance.helperRuntime = { profile: 'ephemeral-npx', launcher };
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((error) => error.includes('$.helperRuntime.launcher')),
      `launcher ${JSON.stringify(launcher)} must be rejected`,
    );
  }
});

test('policy schema rejects an empty helperRuntime.packageSpec', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = { profile: 'ephemeral-npx', packageSpec: '' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.helperRuntime.packageSpec')),
    errors.join('\n'),
  );
});

test('policy schema rejects a whitespace-containing helperRuntime.packageSpec', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = {
    profile: 'ephemeral-npx',
    packageSpec: 'has a space',
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) => error.includes('$.helperRuntime.packageSpec')),
    errors.join('\n'),
  );
});

test('policy schema rejects a shell-metacharacter helperRuntime.packageSpec (idd-skill#1803)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const maliciousSpec of [
    'pkg;touch /tmp/pwned',
    'pkg|touch',
    'pkg`touch`',
    'pkg$(touch)',
  ]) {
    const instance = loadJson(
      'fixtures/schemas/policy.valid.json',
    ) as PolicyFixture;
    instance.helperRuntime = {
      profile: 'ephemeral-npx',
      packageSpec: maliciousSpec,
    };
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((error) => error.includes('$.helperRuntime.packageSpec')),
      `expected ${JSON.stringify(maliciousSpec)} to be rejected: ${errors.join('\n')}`,
    );
  }
});

test('policy schema accepts an npm github-shorthand helperRuntime.packageSpec with a ref', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = loadJson(
    'fixtures/schemas/policy.valid.json',
  ) as PolicyFixture;
  instance.helperRuntime = {
    profile: 'ephemeral-npx',
    packageSpec: 'github:kurone-kito/idd-skill#v1.0.0',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

// ---------------------------------------------------------------------------
// Unsupported format values
// ---------------------------------------------------------------------------

test('checkSchemaKeywords reports unsupported format values', () => {
  const badSchema = { type: 'string', format: 'email' };
  const errors = checkSchemaKeywords(badSchema);
  assert.ok(errors.length > 0, 'Expected at least one error');
  assert.ok(
    errors.some((e) => e.includes('email')),
    `Expected 'email' in errors: ${errors}`,
  );
});

test('checkSchemaKeywords accepts supported format: date-time', () => {
  const goodSchema = { type: 'string', format: 'date-time' };
  assert.deepEqual(checkSchemaKeywords(goodSchema), []);
});

test('format date-time accepts RFC 3339 and rejects other shapes and impossible instants (#3889)', () => {
  const schema = { type: 'string', format: 'date-time' };
  const accepted = [
    '2026-10-08T13:11:23Z',
    '2026-10-08T13:11:23.123456+09:00',
    '2026-10-08t13:11:23z',
    '2028-02-29T00:00:00Z',
    '2000-02-29T00:00:00Z',
  ];
  const rejected = [
    '2026',
    '2026-10',
    '10/08/2026',
    'Oct 8 2026',
    '2026-10-08',
    '2026-10-08T00:00:00',
    '2026-10-08 00:00:00Z',
    '2026-02-31T00:00:00Z',
    '2026-04-31T00:00:00Z',
    '2027-02-29T00:00:00Z',
    '2100-02-29T00:00:00Z',
    '2026-10-08T24:00:00Z',
    '2026-10-08T12:00:00+0900',
    '2026-10-08T12:60:00Z',
    '2026-10-08T12:00:60Z',
    '2026-10-08T12:00:00+24:00',
    '2026-10-08T12:00:00+09:60',
  ];
  for (const value of accepted) {
    assert.deepEqual(validate(value, schema), [], value);
  }
  for (const value of rejected) {
    const errors = validate(value, schema);
    assert.equal(errors.length, 1, value);
    assert.match(errors[0], /invalid date-time value/, value);
  }
});

// ---------------------------------------------------------------------------
// Duration regex — must reject "P" and "PT" (no numeric component)
// ---------------------------------------------------------------------------

test("policy schema rejects bare 'P' as staleAge", () => {
  const schema = loadJson('schemas/policy.schema.json');
  const invalid = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  invalid.claimTiming.staleAge = 'P';
  const errors = validate(invalid, schema);
  assert.ok(errors.length > 0, "Expected 'P' to fail duration pattern");
});

test("policy schema rejects bare 'PT' as heartbeatInterval", () => {
  const schema = loadJson('schemas/policy.schema.json');
  const invalid = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  invalid.claimTiming.heartbeatInterval = 'PT';
  const errors = validate(invalid, schema);
  assert.ok(errors.length > 0, "Expected 'PT' to fail duration pattern");
});

test("policy schema rejects 'P1DT' (T with no time unit) as staleAge", () => {
  const schema = loadJson('schemas/policy.schema.json');
  const invalid = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  invalid.claimTiming.staleAge = 'P1DT';
  const errors = validate(invalid, schema);
  assert.ok(errors.length > 0, "Expected 'P1DT' to fail duration pattern");
});

test("policy schema rejects 'P1DT' (T with no time unit) as heartbeatInterval", () => {
  const schema = loadJson('schemas/policy.schema.json');
  const invalid = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  invalid.claimTiming.heartbeatInterval = 'P1DT';
  const errors = validate(invalid, schema);
  assert.ok(errors.length > 0, "Expected 'P1DT' to fail duration pattern");
});

test('policy schema accepts valid durations like PT24H, PT12H, P1D', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const dur of ['PT24H', 'PT12H', 'P1D', 'P1DT30M', 'PT30M']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.claimTiming.staleAge = dur;
    instance.claimTiming.heartbeatInterval = dur;
    const errors = validate(instance, schema);
    assert.deepEqual(
      errors,
      [],
      `Expected "${dur}" to pass but got: ${errors}`,
    );
  }
});

// ---------------------------------------------------------------------------
// Runtime / schema drift prevention
// ---------------------------------------------------------------------------

test('protocol-helpers parseClaimComment output matches claim-marker schema', () => {
  const body = readFileSync(
    new URL('../fixtures/issue-comments/active-claim.md', import.meta.url),
    'utf8',
  );
  const parsed = parseClaimComment(body, '2026-05-09T10:00:00Z');
  assert.ok(parsed !== null, 'parseClaimComment returned null');

  const schema = loadJson('schemas/claim-marker.schema.json');
  const errors = validate(parsed, schema);
  assert.deepEqual(
    errors,
    [],
    `Schema/runtime drift detected:\n${errors.join('\n')}`,
  );
});

test('protocol-helpers parseForcedHandoffComment output matches forced-handoff schema', () => {
  const body = [
    '<!-- forced-handoff: {"old-agent-id":"github-copilot-cli-old","old-claim-id":"claim-20260512T090000Z-337-old","new-agent-id":"github-copilot-cli-new","new-claim-id":"claim-20260512T110000Z-337-new","branch":"issue/337-feat-protocol-add-auditable-forced","linked-pr":"341","forced-by":"kurone-kito","reason":"operator-approved-recovery","timestamp":"2026-05-12T11:00:00Z","context-scope":"issue-plus-pr"} -->',
    '',
    'Forced handoff approved by kurone-kito. I verified that the current',
    'owning session or agent is unavailable. This transfers ownership away',
    'from claim `claim-20260512T090000Z-337-old` on branch `issue/337-feat-protocol-add-auditable-forced` for PR #341.',
    'If the prior session resumes, it must stop immediately and must not',
    'push, comment, resolve review state, or merge until a maintainer',
    'reassigns ownership.',
  ].join('\n');
  const parsed = parseForcedHandoffComment(body, '2026-05-12T11:00:05Z');
  assert.ok(parsed !== null, 'parseForcedHandoffComment returned null');

  const schema = loadJson('schemas/forced-handoff-marker.schema.json');
  const errors = validate(parsed, schema);
  assert.deepEqual(
    errors,
    [],
    `Schema/runtime drift detected:\n${errors.join('\n')}`,
  );
});

test('forced-handoff schema rejects marker-breaking token values', () => {
  const schema = loadJson('schemas/forced-handoff-marker.schema.json');
  const base = loadJson(
    'fixtures/schemas/forced-handoff-marker.valid.json',
  ) as JsonRecord;

  for (const [field, value] of [
    ['oldAgentId', 'agent-->'],
    ['oldClaimId', 'claim<!--x'],
    ['newAgentId', 'new<!--x'],
    ['newClaimId', 'new-->'],
    ['branch', 'issue/337-<!--bad'],
    ['forcedBy', 'owner-->'],
    ['reason', 'operator-->note'],
  ]) {
    const instance = { ...base, [field]: value };
    const errors = validate(instance, schema);
    assert.ok(
      errors.length > 0,
      `Expected ${field}=${value} to fail schema validation`,
    );
  }
});

// ---------------------------------------------------------------------------
// Claim ID pattern — accepts opaque tokens including hyphens
// ---------------------------------------------------------------------------

test('claim-marker schema accepts hyphenated claim IDs', () => {
  const schema = loadJson('schemas/claim-marker.schema.json');
  const base = loadJson(
    'fixtures/schemas/claim-marker.valid.json',
  ) as JsonRecord;
  for (const id of ['abc-123', 'claim-1', '4018f4c673f8', 'x-y-z']) {
    const instance = { ...base, claimId: id };
    const errors = validate(instance, schema);
    assert.deepEqual(
      errors,
      [],
      `Expected "${id}" to be valid but got: ${errors}`,
    );
  }
});

test('claim-marker schema rejects claim IDs containing whitespace', () => {
  const schema = loadJson('schemas/claim-marker.schema.json');
  const base = loadJson(
    'fixtures/schemas/claim-marker.valid.json',
  ) as JsonRecord;
  for (const id of ['invalid id', 'has space', 'tab\there']) {
    const instance = { ...base, claimId: id };
    const errors = validate(instance, schema);
    assert.ok(errors.length > 0, `Expected "${id}" to fail pattern but passed`);
  }
});

// ---------------------------------------------------------------------------
// Phase-graph referential integrity
// ---------------------------------------------------------------------------

test('validatePhaseGraph accepts a valid graph', () => {
  const graph = {
    nodes: [
      { id: 'A', next: ['B'] },
      { id: 'B', next: [] },
    ],
  };
  assert.deepEqual(validatePhaseGraph(graph), []);
});

test('validatePhaseGraph reports dangling next reference', () => {
  const graph = { nodes: [{ id: 'A', next: ['missing'] }] };
  const errors = validatePhaseGraph(graph);
  assert.ok(errors.length > 0, 'Expected error for dangling reference');
  assert.ok(
    errors.some((e) => e.includes('missing')),
    `Expected 'missing' in errors: ${errors}`,
  );
});

test('validatePhaseGraph reports duplicate node ids', () => {
  const graph = {
    nodes: [
      { id: 'A', next: [] },
      { id: 'A', next: [] },
    ],
  };
  const errors = validatePhaseGraph(graph);
  assert.ok(
    errors.some((e) => e.includes('Duplicate')),
    `Expected duplicate error: ${errors}`,
  );
});

test('phase-graph.json has no dangling references', () => {
  const graph = loadJson('schemas/phase-graph.json');
  assert.deepEqual(validatePhaseGraph(graph), []);
});

test('every phase-graph.json node id is a canonical phase id or the documented A exemption', () => {
  const graph = loadJson('schemas/phase-graph.json') as {
    nodes: { id: string }[];
  };
  const resolver = createPhaseIdResolver();
  for (const node of graph.nodes) {
    if (node.id === 'A') {
      // Deliberate exemption: `phase-id-resolver.mts`'s own header comment
      // documents `A` as "the collapsed routing-graph-only node in
      // `schemas/phase-graph.json`" -- intentionally non-canonical, the
      // same decision `tests/phase-id-resolver.test.mts`'s
      // `assertUnknownPhaseId('A')` encodes from the opposite direction.
      continue;
    }
    const resolution = resolver.resolve(node.id);
    assert.equal(
      resolution.matchedBy,
      'canonical',
      `phase-graph node id "${node.id}" must be a canonical phase id, not a legacy alias`,
    );
    assert.equal(
      resolution.canonicalPhaseId,
      node.id,
      `phase-graph node id "${node.id}" must resolve to itself`,
    );
  }
});

// ---------------------------------------------------------------------------
// lastChecked — optional milliseconds in ISO 8601 timestamp
// ---------------------------------------------------------------------------

test('live-status-digest schema accepts lastChecked without milliseconds', () => {
  const schema = loadJson('schemas/live-status-digest.schema.json');
  const base = loadJson(
    'fixtures/schemas/live-status-digest.valid.json',
  ) as JsonRecord;
  const errors = validate(base, schema);
  assert.deepEqual(errors, [], `Expected no-ms timestamp to pass: ${errors}`);
});

test('live-status-digest schema accepts lastChecked with milliseconds', () => {
  const schema = loadJson('schemas/live-status-digest.schema.json');
  const base = loadJson(
    'fixtures/schemas/live-status-digest.valid.json',
  ) as JsonRecord;
  const instance = { ...base, lastChecked: '2026-01-01T00:00:00.123Z' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, [], `Expected ms timestamp to pass: ${errors}`);
});

// ---------------------------------------------------------------------------
// phase-graph invalid fixture — graph-invalid (dangling ref) is caught
// ---------------------------------------------------------------------------

test('phase-graph invalid fixture fails via graph validation (dangling ref)', () => {
  const { ok } = validateFixture(
    'schemas/phase-graph.schema.json',
    'fixtures/schemas/phase-graph.invalid.json',
    false,
  );
  assert.ok(
    ok,
    'Expected graph-invalid fixture to be caught by validateFixture',
  );
});

// ---------------------------------------------------------------------------
// policy schema — parameterization keys (#468, #470)
// ---------------------------------------------------------------------------

test('policy schema accepts ciWait.runningTimeout ISO 8601 duration', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciWait = { runningTimeout: 'PT30M' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts ciWait.generationTimeout ISO 8601 duration', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciWait = { generationTimeout: 'PT10M' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts ciWait.rerunPolicy values', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const rerunOnce = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  rerunOnce.ciWait = { rerunPolicy: 'rerun-once' };
  assert.deepEqual(validate(rerunOnce, schema), []);

  const hold = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  hold.ciWait = { rerunPolicy: 'hold' };
  assert.deepEqual(validate(hold, schema), []);
});

test('policy schema accepts ciWait without nested keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciWait = {};
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects ciWait.runningTimeout non-duration string', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciWait = { runningTimeout: '30 minutes' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects ciWait.generationTimeout empty duration (PT)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciWait = { generationTimeout: 'PT' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects ciWait.rerunPolicy unknown value', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciWait = { rerunPolicy: 'rerun-forever' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciWait')),
    errors.join('\n'),
  );
});

test('policy schema accepts ciGate selector and waiver policy keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciGate = {
    externalChecks: {
      advisory: [{ selector: 'Copilot code review', matchMode: 'exact' }],
      waivable: [{ selector: 'CodeRabbit*', matchMode: 'glob' }],
    },
    externalCheckWaivers: {
      mode: 'maintainer-authorized',
      authorityPolicy: 'all-write-permission-actors',
      maxValidity: 'PT12H',
    },
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts ciGate without nested keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciGate = {};
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects ciGate empty selector arrays', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciGate = {
    externalChecks: {
      advisory: [],
    },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciGate')),
    errors.join('\n'),
  );
});

test('policy schema rejects ciGate selector entries without selector', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciGate = {
    externalChecks: {
      waivable: [{ matchMode: 'exact' }],
    },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciGate')),
    errors.join('\n'),
  );
});

test('policy schema rejects ciGate selector entries with unknown matchMode', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciGate = {
    externalChecks: {
      waivable: [{ selector: 'CodeRabbit*', matchMode: 'regex' }],
    },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciGate')),
    errors.join('\n'),
  );
});

test('policy schema rejects ciGate selector entries with unknown properties', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciGate = {
    externalChecks: {
      waivable: [{ selector: 'CodeRabbit*', matchMode: 'glob', extra: true }],
    },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciGate')),
    errors.join('\n'),
  );
});

test('policy schema rejects ciGate waiver mode unknown value', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciGate = {
    externalCheckWaivers: {
      mode: 'always-on',
    },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciGate')),
    errors.join('\n'),
  );
});

test('policy schema rejects ciGate maxValidity empty duration (PT)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.ciGate = {
    externalCheckWaivers: {
      maxValidity: 'PT',
    },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('ciGate')),
    errors.join('\n'),
  );
});

test('policy schema accepts stallRecovery.quietWindow ISO 8601 duration', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.stallRecovery = { quietWindow: 'PT30M' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts stallRecovery without quietWindow', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.stallRecovery = {};
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects stallRecovery.quietWindow non-duration string', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.stallRecovery = { quietWindow: '30 minutes' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('stallRecovery')),
    errors.join('\n'),
  );
});

test('policy schema rejects stallRecovery.quietWindow empty duration (P)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.stallRecovery = { quietWindow: 'P' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('stallRecovery')),
    errors.join('\n'),
  );
});

test('policy schema rejects stallRecovery.quietWindow empty time marker (PT)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.stallRecovery = { quietWindow: 'PT' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('stallRecovery')),
    errors.join('\n'),
  );
});

test('policy schema accepts issueAuthoring authoring label and stale age', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    maxClarificationRounds: 3,
    authoringLabelName: 'status:authoring',
    authoringStaleAge: 'PT4H',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts missing issueAuthoring object', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  delete instance.issueAuthoring;
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts issueAuthoring without maxClarificationRounds', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    authoringLabelName: 'status:authoring',
    authoringStaleAge: 'PT4H',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts issueAuthoring without authoringLabelName', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    maxClarificationRounds: 3,
    authoringStaleAge: 'PT4H',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts issueAuthoring without authoringStaleAge', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    maxClarificationRounds: 3,
    authoringLabelName: 'status:authoring',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects issueAuthoring authoringLabelName empty string', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    maxClarificationRounds: 3,
    authoringLabelName: '',
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('issueAuthoring.authoringLabelName')),
    errors.join('\n'),
  );
});

test('policy schema rejects issueAuthoring authoringStaleAge non-duration string', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    maxClarificationRounds: 3,
    authoringStaleAge: 'not-a-duration',
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('issueAuthoring.authoringStaleAge')),
    errors.join('\n'),
  );
});

test('policy schema accepts issueAuthoring.heartbeatCoalesceWindow (#2768)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    maxClarificationRounds: 3,
    heartbeatCoalesceWindow: 'PT2M',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects issueAuthoring heartbeatCoalesceWindow non-duration string (#2768)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    maxClarificationRounds: 3,
    heartbeatCoalesceWindow: 'not-a-duration',
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('issueAuthoring.heartbeatCoalesceWindow')),
    errors.join('\n'),
  );
});

test('policy schema accepts issueAuthoring journalIssue', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    journalIssue: 'kurone-kito/idd-skill#2674',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects issueAuthoring journalIssue without an owner/repo#number shape', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    journalIssue: 'not-a-valid-ref',
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('issueAuthoring.journalIssue')),
    errors.join('\n'),
  );
});

test('policy schema rejects issueAuthoring journalIssue with a zero-valued issue number', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    journalIssue: 'kurone-kito/idd-skill#0',
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('issueAuthoring.journalIssue')),
    errors.join('\n'),
  );
});

test('policy schema rejects issueAuthoring journalIssue with a leading-zero issue number', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    journalIssue: 'kurone-kito/idd-skill#0042',
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('issueAuthoring.journalIssue')),
    errors.join('\n'),
  );
});

test('policy schema accepts issueAuthoring retiredJournalIssues', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    journalIssue: 'kurone-kito/idd-skill#4748',
    retiredJournalIssues: ['kurone-kito/idd-skill#2674'],
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects a malformed or empty issueAuthoring retiredJournalIssues', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const retiredJournalIssues of [['not-a-valid-ref'], []]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.issueAuthoring = { retiredJournalIssues };
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((e) => e.includes('issueAuthoring.retiredJournalIssues')),
      `${JSON.stringify(retiredJournalIssues)}: ${errors.join('\n')}`,
    );
  }
});

test('policy schema retiredJournalIssues items use the journalIssue pattern', () => {
  const schema = loadJson('schemas/policy.schema.json') as {
    properties: {
      issueAuthoring: {
        properties: Record<string, { pattern?: string; items?: unknown }>;
      };
    };
  };
  const properties = schema.properties.issueAuthoring.properties;
  const journalPattern = properties.journalIssue?.pattern;
  assert.ok(journalPattern);
  assert.equal(
    (properties.retiredJournalIssues?.items as { pattern?: string })?.pattern,
    journalPattern,
  );
});

test('policy schema accepts issueAuthoring.adversarialReview delegate and wait ceiling (#3599)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    adversarialReview: {
      waitCeiling: 'PT20M',
      delegate: { command: 'draft-review', mode: 'combined' },
    },
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts issueAuthoring.adversarialReview.delegate JSON null (#3599)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    adversarialReview: { delegate: null },
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects an unknown issueAuthoring.adversarialReview key (#3599)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    adversarialReview: { waitCeiling: 'PT20M', unexpectedKey: true },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) =>
      error.includes('$.issueAuthoring.adversarialReview'),
    ),
    errors.join('\n'),
  );
});

test('policy schema rejects an unknown issueAuthoring.adversarialReview.delegate key (#3599)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    adversarialReview: {
      delegate: { command: 'draft-review', bogus: 1 },
    },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) =>
      error.includes('$.issueAuthoring.adversarialReview.delegate'),
    ),
    errors.join('\n'),
  );
});

test('policy schema rejects an unrecognized issueAuthoring.adversarialReview.delegate.mode (#3599)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    adversarialReview: {
      delegate: { command: 'draft-review', mode: 'always' },
    },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) =>
      error.includes('$.issueAuthoring.adversarialReview.delegate.mode'),
    ),
    errors.join('\n'),
  );
});

test('policy schema rejects a non-positive issueAuthoring.adversarialReview.waitCeiling (#3599)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    adversarialReview: { waitCeiling: 'PT0S' },
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((error) =>
      error.includes('$.issueAuthoring.adversarialReview.waitCeiling'),
    ),
    errors.join('\n'),
  );
});

test('policy schema rejects issueAuthoring unexpected extra keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.issueAuthoring = {
    maxClarificationRounds: 3,
    authoringLabelName: 'status:authoring',
    authoringStaleAge: 'PT4H',
    unexpectedKey: true,
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some(
      (e) => e.includes('$.issueAuthoring') && e.includes('"unexpectedKey"'),
    ),
    errors.join('\n'),
  );
});

test('policy schema accepts labels with all three fields', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = {
    roadmapLabelName: 'roadmap',
    blockedByHumanLabelName: 'status:blocked-by-human',
    needsDecisionLabelName: 'status:needs-decision',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts missing labels object', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  delete instance.labels;
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts labels without roadmapLabelName', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = {
    blockedByHumanLabelName: 'status:blocked-by-human',
    needsDecisionLabelName: 'status:needs-decision',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts labels without blockedByHumanLabelName', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = {
    roadmapLabelName: 'roadmap',
    needsDecisionLabelName: 'status:needs-decision',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts labels without needsDecisionLabelName', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = {
    roadmapLabelName: 'roadmap',
    blockedByHumanLabelName: 'status:blocked-by-human',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects labels roadmapLabelName empty string', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = { roadmapLabelName: '' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('labels.roadmapLabelName')),
    errors.join('\n'),
  );
});

test('policy schema rejects labels blockedByHumanLabelName empty string', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = { blockedByHumanLabelName: '' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('labels.blockedByHumanLabelName')),
    errors.join('\n'),
  );
});

test('policy schema rejects labels needsDecisionLabelName empty string', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = { needsDecisionLabelName: '' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('labels.needsDecisionLabelName')),
    errors.join('\n'),
  );
});

test('policy schema accepts labels.authoringOnlyLabelName (#4109)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = { authoringOnlyLabelName: 'status:authoring-only' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects labels authoringOnlyLabelName empty string (#4109)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = { authoringOnlyLabelName: '' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('labels.authoringOnlyLabelName')),
    errors.join('\n'),
  );
});

test('policy schema rejects labels unexpected extra keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = {
    roadmapLabelName: 'roadmap',
    unexpectedKey: true,
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('$.labels') && e.includes('"unexpectedKey"')),
    errors.join('\n'),
  );
});

test('policy schema accepts labels.untrustedLabelerLogins as a non-empty string array', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = {
    untrustedLabelerLogins: ['triage-bot', 'auto-labeler[bot]'],
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects labels.untrustedLabelerLogins of the wrong type', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = { untrustedLabelerLogins: 'triage-bot' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('$.labels.untrustedLabelerLogins')),
    errors.join('\n'),
  );
});

test('policy schema rejects an empty labels.untrustedLabelerLogins array', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = { untrustedLabelerLogins: [] };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('$.labels.untrustedLabelerLogins')),
    errors.join('\n'),
  );
});

test('policy schema rejects a labels.untrustedLabelerLogins entry that is not a non-empty string', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.labels = { untrustedLabelerLogins: [''] };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('$.labels.untrustedLabelerLogins[0]')),
    errors.join('\n'),
  );
});

test('policy schema rejects a whitespace-only labels.untrustedLabelerLogins entry', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  // A whitespace-only login can never match a real GitHub actor; the `\S`
  // pattern rejects it at validation time instead of letting a validated
  // configuration silently cover no actor (mirrors the same rationale as
  // worktreeGuard.branchPatterns above).
  instance.labels = { untrustedLabelerLogins: [' '] };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('$.labels.untrustedLabelerLogins[0]')),
    errors.join('\n'),
  );
});

test('policy schema accepts forcedHandoff.mode human-gated', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.forcedHandoff = { mode: 'human-gated' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts forcedHandoff.mode disabled', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.forcedHandoff = { mode: 'disabled' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts forcedHandoff.authorityPolicy', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.forcedHandoff = { authorityPolicy: 'all-write-permission-actors' };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects forcedHandoff.mode unknown value', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.forcedHandoff = { mode: 'semi-gated' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('forcedHandoff')),
    errors.join('\n'),
  );
});

test('policy schema accepts markerTrust.allowCollaboratorMarkers true', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.markerTrust = { allowCollaboratorMarkers: true };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema accepts markerTrust.allowCollaboratorMarkers false', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.markerTrust = { allowCollaboratorMarkers: false };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects markerTrust.allowCollaboratorMarkers non-boolean', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.markerTrust = { allowCollaboratorMarkers: 'yes' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('markerTrust')),
    errors.join('\n'),
  );
});

test('policy schema accepts advisoryWait request cap and duration keys', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = {
    requestCap: 12,
    pendingWindow: 'PT45M',
    settledWindow: 'PT15M',
    pollInterval: 'PT3M',
    capExhaustedRoute: 'hold',
  };
  const errors = validate(instance, schema);
  assert.deepEqual(errors, []);
});

test('policy schema rejects advisoryWait.requestCap below 1', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = { requestCap: 0 };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('advisoryWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects advisoryWait.requestCap string values', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = { requestCap: '1' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('advisoryWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects advisoryWait pending/settled/poll durations when malformed', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = {
    pendingWindow: 'P1DT',
    settledWindow: 'PT',
    pollInterval: 'P',
  };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('advisoryWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects advisoryWait lowercase duration values', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = { pendingWindow: 'pt1m' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('advisoryWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects advisoryWait zero-length durations', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = { pendingWindow: 'PT0M' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('advisoryWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects advisoryWait second-based durations', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = { pollInterval: 'PT30S' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('advisoryWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects advisoryWait.capExhaustedRoute unknown value', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = { capExhaustedRoute: 'merge-anyway' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('advisoryWait')),
    errors.join('\n'),
  );
});

test('policy schema rejects advisoryWait.capExhaustedRoute padded values', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.advisoryWait = { capExhaustedRoute: ' hold ' };
  const errors = validate(instance, schema);
  assert.ok(
    errors.some((e) => e.includes('advisoryWait')),
    errors.join('\n'),
  );
});

test('validator enforces exclusiveMinimum for numbers', () => {
  assert.ok(validate(0, { type: 'number', exclusiveMinimum: 0 }).length > 0);
  assert.ok(validate(-1, { type: 'number', exclusiveMinimum: 0 }).length > 0);
  assert.deepEqual(validate(0.5, { type: 'number', exclusiveMinimum: 0 }), []);
});

test('advisory wait state schema rejects non-positive minute values', () => {
  const schema = loadJson('schemas/advisory-wait-state.schema.json');
  const fixture = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/advisory-wait-state.valid.json')),
  );
  fixture.pendingWindowMinutes = 0;
  fixture.settledWindowMinutes = -1;
  fixture.pollIntervalMinutes = 0;
  const errors = validate(fixture, schema);
  assert.ok(
    errors.some((e) => e.includes('exclusiveMinimum')),
    errors.join('\n'),
  );
});

test('pre-merge readiness schema rejects non-positive advisory wait minute values', () => {
  const schema = loadJson('schemas/pre-merge-readiness.schema.json');
  const fixture = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/pre-merge-readiness.valid.json')),
  );
  fixture.advisoryWait.pendingWindowMinutes = 0;
  fixture.advisoryWait.settledWindowMinutes = -1;
  fixture.advisoryWait.pollIntervalMinutes = 0;
  const errors = validate(fixture, schema);
  assert.ok(
    errors.some((e) => e.includes('exclusiveMinimum')),
    errors.join('\n'),
  );
});

test('branch-conflict-state schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/branch-conflict-state.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('branch-conflict-state schema publishes metadata fields', () => {
  const schema = loadJson(
    'schemas/branch-conflict-state.schema.json',
  ) as JsonRecord;
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(
    schema.$id,
    'https://kurone-kito.github.io/idd-skill/schemas/branch-conflict-state.schema.json',
  );
  assert.equal(schema.title, 'Branch Conflict State');
});

test('branch-conflict-state valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/branch-conflict-state.schema.json',
    'fixtures/schemas/branch-conflict-state.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('branch-conflict-state invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/branch-conflict-state.schema.json',
    'fixtures/schemas/branch-conflict-state.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('trial-merge-audit schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/trial-merge-audit.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('trial-merge-audit schema publishes metadata fields', () => {
  const schema = loadJson(
    'schemas/trial-merge-audit.schema.json',
  ) as JsonRecord;
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(
    schema.$id,
    'https://kurone-kito.github.io/idd-skill/schemas/trial-merge-audit.schema.json',
  );
  assert.equal(schema.title, 'Trial Merge Audit');
});

test('trial-merge-audit valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/trial-merge-audit.schema.json',
    'fixtures/schemas/trial-merge-audit.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('trial-merge-audit invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/trial-merge-audit.schema.json',
    'fixtures/schemas/trial-merge-audit.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('discover-roadmap-union schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/discover-roadmap-union.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('discover-roadmap-union schema publishes metadata fields', () => {
  const schema = loadJson(
    'schemas/discover-roadmap-union.schema.json',
  ) as JsonRecord;
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(
    schema.$id,
    'https://kurone-kito.github.io/idd-skill/schemas/discover-roadmap-union.schema.json',
  );
  assert.equal(schema.title, 'Discover Roadmap Union');
});

test('discover-roadmap-union valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/discover-roadmap-union.schema.json',
    'fixtures/schemas/discover-roadmap-union.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('discover-roadmap-union invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/discover-roadmap-union.schema.json',
    'fixtures/schemas/discover-roadmap-union.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('discover-roadmap-incomplete schema uses only allowed keywords', () => {
  const schema = loadJson('schemas/discover-roadmap-incomplete.schema.json');
  assert.deepEqual(checkSchemaKeywords(schema), []);
});

test('discover-roadmap-incomplete schema publishes metadata fields', () => {
  const schema = loadJson(
    'schemas/discover-roadmap-incomplete.schema.json',
  ) as JsonRecord;
  assert.equal(schema.$schema, 'https://json-schema.org/draft/2020-12/schema');
  assert.equal(
    schema.$id,
    'https://kurone-kito.github.io/idd-skill/schemas/discover-roadmap-incomplete.schema.json',
  );
  assert.equal(schema.title, 'Discover Roadmap Incomplete');
});

test('discover-roadmap-incomplete valid fixture passes validation', () => {
  const { ok, errors } = validateFixture(
    'schemas/discover-roadmap-incomplete.schema.json',
    'fixtures/schemas/discover-roadmap-incomplete.valid.json',
    true,
  );
  assert.ok(ok, errors.join('\n'));
});

test('discover-roadmap-incomplete invalid fixture fails validation', () => {
  const { ok } = validateFixture(
    'schemas/discover-roadmap-incomplete.schema.json',
    'fixtures/schemas/discover-roadmap-incomplete.invalid.json',
    false,
  );
  assert.ok(ok, 'Expected invalid fixture to fail schema validation');
});

test('discover-roadmap-incomplete schema rejects a union report and an exhausted claim', () => {
  const incomplete = loadJson(
    'schemas/discover-roadmap-incomplete.schema.json',
  );
  // A complete union report must never validate as an incomplete result.
  const union = loadJson('fixtures/schemas/discover-roadmap-union.valid.json');
  assert.notDeepEqual(validate(union, incomplete), []);
  // And the incomplete result must never validate as a union report, so a
  // union-validating consumer fails closed on it.
  const result = loadJson(
    'fixtures/schemas/discover-roadmap-incomplete.valid.json',
  );
  assert.notDeepEqual(
    validate(result, loadJson('schemas/discover-roadmap-union.schema.json')),
    [],
  );
  const claimsExhausted = JSON.parse(JSON.stringify(result));
  claimsExhausted.incomplete.exhausted = true;
  assert.notDeepEqual(validate(claimsExhausted, incomplete), []);
});

test('discover-roadmap-union schema rejects a non-object activeClaim', () => {
  const schema = loadJson('schemas/discover-roadmap-union.schema.json');
  // Under Design O activeClaim is always an object; the schema now declares
  // `type: object`, so a scalar, string, array, or null must be rejected.
  for (const activeClaim of [42, 'claimed', [], null]) {
    const instance = JSON.parse(
      JSON.stringify(
        loadJson('fixtures/schemas/discover-roadmap-union.valid.json'),
      ),
    );
    instance.leaves[0].activeClaim = activeClaim;
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((error) =>
        error.includes('$.leaves[0].activeClaim: expected type "object"'),
      ),
      `activeClaim ${JSON.stringify(activeClaim)} should be rejected: ${errors.join('\n')}`,
    );
  }
});

test('discover-roadmap-union schema accepts a legacy activeClaim without an id', () => {
  const schema = loadJson('schemas/discover-roadmap-union.schema.json');
  const instance = JSON.parse(
    JSON.stringify(
      loadJson('fixtures/schemas/discover-roadmap-union.valid.json'),
    ),
  );
  instance.leaves[0].activeClaim = {
    present: true,
    stale: true,
    claimId: null,
    agentId: 'legacy-agent',
    heartbeatOverdue: true,
  };

  assert.deepEqual(validate(instance, schema), []);
});

test('discover-roadmap-union schema accepts localWorktree status variants', () => {
  const schema = loadJson('schemas/discover-roadmap-union.schema.json');
  const variants = [
    { status: 'absent', paths: [], reason: null },
    {
      status: 'occupied',
      paths: ['/repo/worktree'],
      reason: 'matching local worktree for issue/101-task',
    },
    {
      status: 'unreadable',
      paths: ['/repo/missing-worktree'],
      reason: 'cannot inspect matching local worktree metadata',
    },
    {
      status: 'unreadable',
      paths: ['/repo/missing-worktree'],
      reason: 'cannot inspect matching local worktree metadata',
      matchedPaths: ['/repo/live-worktree'],
    },
  ];

  for (const localWorktree of variants) {
    const instance = JSON.parse(
      JSON.stringify(
        loadJson('fixtures/schemas/discover-roadmap-union.valid.json'),
      ),
    );
    instance.leaves[0].activeClaim.localWorktree = localWorktree;
    assert.deepEqual(
      validate(instance, schema),
      [],
      `localWorktree ${JSON.stringify(localWorktree)} should be accepted`,
    );
  }
});

test('discover-roadmap-union schema rejects malformed localWorktree objects', () => {
  const schema = loadJson('schemas/discover-roadmap-union.schema.json');
  const variants = [
    { paths: [], reason: null },
    { status: 'unknown', paths: [], reason: null },
    { status: 'absent', paths: [], reason: null, extra: true },
  ];

  for (const localWorktree of variants) {
    const instance = JSON.parse(
      JSON.stringify(
        loadJson('fixtures/schemas/discover-roadmap-union.valid.json'),
      ),
    );
    instance.leaves[0].activeClaim.localWorktree = localWorktree;
    assert.ok(
      validate(instance, schema).length > 0,
      `localWorktree ${JSON.stringify(localWorktree)} should be rejected`,
    );
  }
});

test('policy schema accepts critiqueLoop.deferAllAfterRounds integers of at least 1 (#4750)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const deferAllAfterRounds of [1, 3]) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, deferAllAfterRounds };
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected deferAllAfterRounds ${deferAllAfterRounds} to validate`,
    );
  }
});

test('policy schema rejects an invalid critiqueLoop.deferAllAfterRounds value (#4750)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const deferAllAfterRounds of [0, 1.5, '3']) {
    const instance = JSON.parse(
      JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
    );
    instance.critiqueLoop = { ...instance.critiqueLoop, deferAllAfterRounds };
    const errors = validate(instance, schema);
    assert.ok(
      errors.some((error) =>
        error.includes('$.critiqueLoop.deferAllAfterRounds'),
      ),
      `expected deferAllAfterRounds ${JSON.stringify(deferAllAfterRounds)} to be rejected: ${errors.join('\n')}`,
    );
  }
});

test('policy schema accepts JSON null for critiqueLoop.deferAllAfterRounds as the off value (#4750)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const instance = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  );
  instance.critiqueLoop = {
    ...instance.critiqueLoop,
    deferAllAfterRounds: null,
  };
  const errors = validate(instance, schema);
  assert.equal(
    errors.some((error) =>
      error.includes('$.critiqueLoop.deferAllAfterRounds'),
    ),
    false,
    errors.join('\n'),
  );
});

test('policy schema defines critiqueLoop.deferAllAfterRounds as an integer or null with minimum 1 and its default in words (#4750)', () => {
  const schema = loadJson('schemas/policy.schema.json') as {
    properties: {
      critiqueLoop: {
        properties: {
          deferAllAfterRounds: {
            type?: string;
            minimum?: number;
            default?: unknown;
            description: string;
          };
          deferByUrgency: { description: string };
          deferRelaxAtRounds: { description: string };
        };
      };
    };
  };
  const { properties } = schema.properties.critiqueLoop;
  const property = properties.deferAllAfterRounds;
  assert.deepEqual(property.type, ['integer', 'null']);
  assert.equal(property.minimum, 1);
  assert.equal('default' in property, false);
  const description = property.description.replace(/\s+/g, ' ');
  for (const phrase of [
    'Default: 5',
    'at or above',
    'severity-tiered',
    '--lite',
    'safety-class',
  ]) {
    assert.ok(
      description.includes(phrase),
      `expected the deferAllAfterRounds description to mention ${phrase}`,
    );
  }
  // The two sibling descriptions say the cap takes precedence at or above it.
  const flat = (text: string) => text.replace(/\s+/g, ' ');
  assert.match(
    flat(properties.deferByUrgency.description),
    /at or above `deferAllAfterRounds`, the cap takes precedence/u,
  );
  assert.match(
    flat(properties.deferRelaxAtRounds.description),
    /cap takes precedence over this gradient at or above `deferAllAfterRounds`/u,
  );
});

test('user-global partial critiqueLoop refers to deferAllAfterRounds from the policy schema (#4750)', () => {
  const userGlobal = loadJson('schemas/user-global-config.schema.json') as {
    $defs: {
      partialCritiqueLoop: {
        properties: Record<string, { $ref?: string }>;
      };
    };
  };
  assert.equal(
    userGlobal.$defs.partialCritiqueLoop.properties.deferAllAfterRounds?.$ref,
    'policy.schema.json#/properties/critiqueLoop/properties/deferAllAfterRounds',
  );
});

test('policy schema rejects requireChecklistPass false in the release class (#4886)', () => {
  const policy = loadJson('schemas/policy.schema.json') as {
    properties: { standingApprovals: { properties: { release: unknown } } };
  };
  const release = policy.properties.standingApprovals.properties.release;
  assert.deepEqual(
    validate({ enabled: true, requireChecklistPass: true }, release),
    [],
  );
  assert.ok(
    validate({ enabled: true, requireChecklistPass: false }, release).length >
      0,
    'the schema must reject requireChecklistPass false',
  );
});

// --- #5657 (roadmap #5654): reviewPolicy quiet-window and the reviewWait keys ---

const REVIEW_WAIT_DEFAULTS = {
  quietWindowMinutes: 30,
  requestReviewers: [],
  expectedReviewers: [],
};

function reviewWaitConfig(
  reviewWait: unknown,
  reviewPolicy = 'quiet-window',
): JsonRecord {
  const config = JSON.parse(
    JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')),
  ) as JsonRecord;
  config.reviewPolicy = reviewPolicy;
  config.reviewWait = reviewWait;
  return config;
}

test('policy schema takes reviewPolicy quiet-window and a reviewWait object (#5657)', () => {
  const schema = loadJson('schemas/policy.schema.json') as {
    properties: Record<string, unknown>;
  };
  assert.ok(schema.properties.reviewWait, 'the schema must define reviewWait');
  const config = reviewWaitConfig({
    quietWindow: 'PT0M',
    requestReviewers: ['copilot'],
    expectedReviewers: ['coderabbitai[bot]'],
  });
  assert.deepEqual(validateConfigSection(config, schema, 'reviewWait'), []);
  assert.deepEqual(validate(config, schema), []);
  assert.ok(
    validate(reviewWaitConfig({}, 'quiet-window-typo'), schema).length > 0,
    'an unknown reviewPolicy value must still be rejected',
  );
});

test('policy schema reports reviewWait errors under their own paths (#5657)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const section = (reviewWait: unknown): string[] =>
    validateConfigSection(reviewWaitConfig(reviewWait), schema, 'reviewWait');
  const expectPath = (
    reviewWait: unknown,
    start: string,
    includes?: string,
  ): void => {
    const errors = section(reviewWait);
    assert.ok(
      errors.some(
        (e) => e.startsWith(start) && (includes ? e.includes(includes) : true),
      ),
      `expected an error starting with ${start}${includes ? ` and containing ${includes}` : ''}, got ${JSON.stringify(errors)}`,
    );
  };
  expectPath({ quietWindow: '30m' }, '$.reviewWait.quietWindow');
  expectPath({ other: 1 }, '$.reviewWait:', 'additional property "other"');
  expectPath(
    { requestReviewers: ['my-org/reviewers'] },
    '$.reviewWait.requestReviewers[0]',
  );
  expectPath({ expectedReviewers: [''] }, '$.reviewWait.expectedReviewers[0]');
});

test('reviewWait.quietWindow: the schema pattern and the resolver parser agree on every shape (#5657)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  // [value, minutes the resolver must report; null means the schema rejects it]
  const shapes: Array<[string, number | null]> = [
    ['PT0M', 0],
    ['PT30M', 30],
    ['PT90M', 90],
    ['PT1H', 60],
    ['PT1H30M', 90],
    ['P1D', 1440],
    ['P0D', 0],
    ['P1DT2H30M', 1590],
    ['P', null],
    ['PT', null],
    ['P1DT', null],
    ['PT0S', null],
    ['30m', null],
    ['pt30m', null],
    ['PT1.5M', null],
    [' PT30M', null],
    ['PT30M ', null],
  ];
  for (const [value, minutes] of shapes) {
    const config = reviewWaitConfig({ quietWindow: value });
    const errors = validateConfigSection(config, schema, 'reviewWait');
    if (minutes === null) {
      assert.ok(
        errors.length > 0,
        `the schema must reject ${JSON.stringify(value)}`,
      );
      assert.deepEqual(
        resolveReviewWaitPolicy(config),
        REVIEW_WAIT_DEFAULTS,
        `an invalid ${JSON.stringify(value)} falls back to all defaults`,
      );
    } else {
      assert.deepEqual(errors, [], `the schema must accept ${value}`);
      assert.equal(
        resolveReviewWaitPolicy(config).quietWindowMinutes,
        minutes,
        `${value} resolves to ${minutes} minutes`,
      );
    }
  }
});

test('reviewWait.quietWindow: a digit string too large for a safe integer falls back to the default (#5657)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  for (const value of [
    `PT${'9'.repeat(400)}M`,
    `PT${'9'.repeat(20)}M`,
    'P999999999999D',
  ]) {
    const config = reviewWaitConfig({ quietWindow: value });
    // The schema pattern accepts any digit count; the resolver must not turn it
    // into Infinity or an unsafe integer.
    assert.deepEqual(validateConfigSection(config, schema, 'reviewWait'), []);
    assert.deepEqual(resolveReviewWaitPolicy(config), REVIEW_WAIT_DEFAULTS);
  }
});

test('resolveReviewWaitPolicy fills defaults, keeps zero, and falls back on an invalid section (#5657)', () => {
  assert.equal(DEFAULT_REVIEW_WAIT_QUIET_WINDOW_MINUTES, 30);
  assert.equal(
    resolveReviewWaitPolicy({ reviewWait: { quietWindow: 'PT0M' } })
      .quietWindowMinutes,
    0,
  );
  assert.equal(resolveReviewWaitPolicy({}).quietWindowMinutes, 30);
  assert.deepEqual(resolveReviewWaitPolicy({}), REVIEW_WAIT_DEFAULTS);
  assert.deepEqual(resolveReviewWaitPolicy(), REVIEW_WAIT_DEFAULTS);
  assert.deepEqual(resolveReviewWaitPolicy(null), REVIEW_WAIT_DEFAULTS);
  assert.deepEqual(
    resolveReviewWaitPolicy({ reviewWait: { quietWindow: '30m' } }),
    REVIEW_WAIT_DEFAULTS,
  );
  assert.deepEqual(
    resolveReviewWaitPolicy({
      reviewWait: {
        quietWindow: 'PT5M',
        requestReviewers: ['copilot'],
        expectedReviewers: ['coderabbitai[bot]'],
      },
    }),
    {
      quietWindowMinutes: 5,
      requestReviewers: ['copilot'],
      expectedReviewers: ['coderabbitai[bot]'],
    },
  );
  // A reviewWait that is not an object is a schema error, so it falls back too.
  for (const reviewWait of [null, [], 'x', 5]) {
    assert.deepEqual(
      resolveReviewWaitPolicy({ reviewWait }),
      REVIEW_WAIT_DEFAULTS,
      `a ${JSON.stringify(reviewWait)} reviewWait falls back to all defaults`,
    );
  }
  // A key that is left out keeps its own default.
  assert.deepEqual(
    resolveReviewWaitPolicy({ reviewWait: { requestReviewers: ['a'] } }),
    { quietWindowMinutes: 30, requestReviewers: ['a'], expectedReviewers: [] },
  );
  assert.deepEqual(
    resolveReviewWaitPolicy({ reviewWait: { quietWindow: 'P1DT2H30M' } }),
    { ...REVIEW_WAIT_DEFAULTS, quietWindowMinutes: 1590 },
  );
  // Each call returns fresh arrays, so a caller cannot change the defaults.
  const first = resolveReviewWaitPolicy({});
  first.requestReviewers.push('mutated');
  assert.deepEqual(resolveReviewWaitPolicy({}).requestReviewers, []);
});

test('resolveReviewWaitPolicy ignores an invalid reviewWait section as a whole: an invalid key beside a valid quietWindow (#5657)', () => {
  assert.deepEqual(
    resolveReviewWaitPolicy({
      reviewWait: { quietWindow: 'PT10M', other: 1 },
    }),
    REVIEW_WAIT_DEFAULTS,
    'an invalid section is not partly applied: the valid quietWindow is ignored',
  );
});

test('resolveReviewWaitPolicy ignores an invalid reviewWait section as a whole: a team entry beside a valid quietWindow (#5657)', () => {
  assert.deepEqual(
    resolveReviewWaitPolicy({
      reviewWait: { quietWindow: 'PT10M', requestReviewers: ['my-org/x'] },
    }),
    REVIEW_WAIT_DEFAULTS,
    'an invalid section is not partly applied: the valid quietWindow is ignored',
  );
  assert.deepEqual(
    resolveReviewWaitPolicy({
      reviewWait: { requestReviewers: ['my-org/reviewers'] },
    }),
    REVIEW_WAIT_DEFAULTS,
    'a team entry makes the whole section invalid, so all defaults apply',
  );
});

test('the reviewPolicy description names exactly the values that make advisory-convergence not applicable (#5657)', () => {
  const schema = loadJson('schemas/policy.schema.json') as {
    properties: {
      reviewPolicy: { oneOf: { enum: string[] }[]; description: string };
    };
  };
  const { oneOf, description } = schema.properties.reviewPolicy;
  const values = oneOf.flatMap((branch) => branch.enum);
  const marker = '`advisory-convergence` also reads this field:';
  const start = description.indexOf(marker);
  assert.ok(
    start >= 0,
    'the description must keep its advisory-convergence clause',
  );
  const end = description.indexOf('`not_applicable`', start);
  assert.ok(end > start, 'the clause must name the not_applicable outcome');
  const clause = description.slice(start, end);
  for (const value of values) {
    assert.equal(
      clause.includes(`\`${value}\``),
      reviewPolicyNotApplicableReason(value) !== null,
      `the reviewPolicy description must list ${value} before not_applicable exactly when advisory-convergence maps it to not applicable`,
    );
  }
});

test('policy schema accepts all five reviewPolicy values and rejects an unknown one (#5676)', () => {
  const schema = loadJson('schemas/policy.schema.json');
  const base = () =>
    JSON.parse(JSON.stringify(loadJson('fixtures/schemas/policy.valid.json')));
  for (const reviewPolicy of [
    'quiet-window',
    'human-required',
    'no-advisory',
    'copilot-advisory',
    'external-bot',
  ]) {
    const instance = base();
    instance.reviewPolicy = reviewPolicy;
    assert.deepEqual(
      validate(instance, schema),
      [],
      `expected ${reviewPolicy} to validate`,
    );
  }
  const bad = base();
  bad.reviewPolicy = 'bogus';
  assert.ok(validate(bad, schema).some((error) => error.includes('oneOf')));
});

test('policy schema marks the three advisory-bot keys as deprecated with the pinned lead sentence (#5676)', () => {
  const { properties } = loadJson('schemas/policy.schema.json') as {
    properties: Record<string, { deprecated?: boolean; description?: string }>;
  };
  for (const key of [
    'advisoryWait',
    'advisoryConvergence',
    'externalAdvisoryBot',
  ]) {
    assert.equal(
      properties[key]?.deprecated,
      true,
      `${key} must be deprecated`,
    );
    assert.match(
      properties[key]?.description ?? '',
      /^Deprecated since \d+\.\d+\.\d+; the quiet-window review wait does not read it\. /,
      `${key} must start with the deprecation sentence`,
    );
  }
});

test('isQuietWindowPolicy is true only for reviewPolicy quiet-window (#5657)', () => {
  assert.equal(isQuietWindowPolicy({ reviewPolicy: 'quiet-window' }), true);
  assert.equal(
    isQuietWindowPolicy({ reviewPolicy: 'copilot-advisory' }),
    false,
  );
  assert.equal(isQuietWindowPolicy({}), false);
  assert.equal(isQuietWindowPolicy(null), false);
  assert.equal(isQuietWindowPolicy(undefined), false);
  assert.equal(isQuietWindowPolicy('quiet-window'), false);
  assert.equal(isQuietWindowPolicy(['quiet-window']), false);
});
