import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  copyFileSync,
  cpSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  type DistributionSelectionReport,
  isNoFollowReadSupported,
} from '../src/scripts/distribution-selection.mts';
import {
  buildCommandCatalog,
  collectVendoredFiles,
  PROFILE_NAMES,
  readHelperExtraRuntimeFiles,
  resolveHelperEntryClosure,
} from '../src/scripts/helper-runtime-manifest.mts';
// Importing the CLI module directly is only possible because its top-level
// statements are guarded behind `import.meta.main` (#1210 pattern, migrated
// from isCliExecution() by #1447); an import-time CLI run would parse
// process.argv and abort this test process.
import {
  applyImportPlan,
  applySubstitutionPlan,
  applyUntrustedLabelerGuardPlan,
  buildImportPlan,
  buildSubstitutionPlan,
  buildUntrustedLabelerGuardWorkflowContent,
  checkGitRemoteBranchExists,
  checkHeldSchemaDrift,
  checkHelperLoad,
  checkManifestCompleteness,
  checkPackagePinWarning,
  checkPlaceholderResidue,
  checkStaleImportSignal,
  type DistributionCliCommand,
  type DistributionCliServices,
  deriveDevelopmentBranchCandidate,
  deriveInstallDepsCommand,
  deriveMarkerPrefix,
  deriveValidateCommands,
  escapeJsonStringContent,
  executeDistributionCli,
  HEAR_NON_TTY_ERROR,
  listSkippedPlaceholderPaths,
  MARKER_PREFIX_PATTERN,
  ONBOARDING_PLACEHOLDERS,
  parseRemoteRepoRef,
  partitionScansByScope,
  planUntrustedLabelerGuardWorkflow,
  readExistingCommandsTable,
  readPreparedDistributionManifest,
  resolveConfinedDirectory,
  resolveCoreTemplateFiles,
  resolveImportFiles,
  resolvePlaceholderScanScope,
  resolvePlaceholderValues,
  restoreExistingCommandsTable,
  runHearWizard,
  runRecordPolicyCli,
  runVerify,
  SCAN_EXCLUDED_PATHS,
  sanitizedGitEnvironment,
  scanPlaceholderTokens,
  UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH,
  withSanitizedGitEnvironment,
} from '../src/scripts/idd-onboard.mts';
import { loadOnboardingHearingCatalog } from '../src/scripts/onboarding-hearing.mts';
import type { PromptFn } from '../src/scripts/readline-prompt.mts';
import type { FsOps } from '../src/scripts/user-global-paths.mts';
import { loadJson, validate } from '../src/scripts/validate-schemas.mts';
import {
  type FixtureGhRule,
  fixtureEnv,
  pinLoadControlOff,
  useFixtureGh,
} from './test-utils.mts';

const REPO_ROOT = resolve(fileURLToPath(import.meta.url), '..', '..');
const PLACEHOLDERS_DOC = join(
  REPO_ROOT,
  'idd-template',
  'docs',
  'onboarding',
  'placeholders.md',
);
const ONBOARDING_DOC = join(REPO_ROOT, 'idd-template', 'ONBOARDING.md');

/**
 * The real repo's own core (default-profile) placeholder-scan scope
 * (#3291) — the same set `--substitute`'s own `resolveBundleRoot(
 * import.meta.dirname)` resolution lands on when run from this checkout,
 * and what `importAndSubstitute`'s default-profile import below produces.
 * Computed once (real filesystem read, not a fixture) and reused by every
 * `checkPlaceholderResidue` call below built on a `REPO_ROOT`-sourced
 * import.
 */
const CORE_SCAN_SCOPE = resolvePlaceholderScanScope(
  resolveImportFiles(REPO_ROOT).files,
);

const createdFixtureDirs: string[] = [];

/**
 * `mkdtempSync` under `tmpdir()`, tracked for teardown in the `after()` hook
 * below. Rejects a `prefix` containing a path separator and verifies the
 * created directory is a direct child of `tmpdir()`, so the recursive,
 * forced teardown below can never reach outside `tmpdir()` even if a future
 * call site passes a qualified or traversal-shaped prefix.
 */
function trackedMkdtemp(prefix: string): string {
  if (
    prefix.includes('/') ||
    prefix.includes('\\') ||
    prefix === '' ||
    prefix === '.' ||
    prefix === '..'
  ) {
    throw new Error(
      `trackedMkdtemp: prefix must be a plain, non-empty, non-dot-segment string: ${prefix}`,
    );
  }
  const dir = mkdtempSync(join(tmpdir(), prefix));
  if (dirname(dir) !== resolve(tmpdir())) {
    // Unreachable given the prefix guard above; kept as defense-in-depth
    // for a future change to the guard or to Node's join() behavior.
    rmSync(dir, { recursive: true, force: true });
    throw new Error(
      `trackedMkdtemp: refusing to track a directory outside tmpdir(): ${dir}`,
    );
  }
  createdFixtureDirs.push(dir);
  return dir;
}

function makeFixtureDir(): string {
  return trackedMkdtemp('idd-onboard-');
}

after(() => {
  for (const dir of createdFixtureDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

// This source repository's own config enables load control (#3702). The
// hearing tests gather `gh` evidence, which would write host-local load-control
// state; run them with it off. Load control has its own tests in
// gh-exec-load-control.test.mts. Pinning it off is not network isolation; the
// fixture `gh` installed below provides that (#3745).
let restoreLoadControl: (() => void) | undefined;
before(() => {
  restoreLoadControl = pinLoadControlOff();
});
after(() => {
  restoreLoadControl?.();
});

const GH_VERSION = 'gh version 2.99.0 (idd-onboard fixture)';
const HEAR_REPO_VIEW_ARGS = [
  'repo',
  'view',
  'trusted-user-a/hear-fixture',
  '--json',
  'defaultBranchRef',
];
/**
 * The `gh` reads the hearing evidence makes, in-process and from the spawned
 * `bin/idd-onboard.mjs`: the CLI version, the host login state (reached once
 * `--version` succeeds) and the origin repository's default branch.
 */
const HEAR_GH_RESPONSES: FixtureGhRule[] = [
  { args: ['--version'], stdout: `${GH_VERSION}\nfixture release notes\n` },
  { args: ['auth', 'status'] },
  { args: HEAR_REPO_VIEW_ARGS, stdout: '{"defaultBranchRef":{"name":"main"}}' },
];
const fixtureGh = useFixtureGh({ responses: HEAR_GH_RESPONSES });

/** Run `body` with `rules` as the only canned `gh` answers. */
function withHearGhResponses<T>(rules: FixtureGhRule[], body: () => T): T {
  fixtureGh.setResponses(rules);
  try {
    return body();
  } finally {
    fixtureGh.setResponses(HEAR_GH_RESPONSES);
  }
}

const ALL_OVERRIDES = {
  REPO_NAME: 'my-app',
  PROJECT_MARKER_PREFIX: 'my-app',
  TRUSTED_MARKER_ACTOR: 'trusted-user-a',
  FIX_VALIDATE_COMMANDS: 'npm run lint:fix && npm run lint',
  PRE_PUSH_VALIDATE_COMMANDS: 'npm run lint && npm run test',
  POST_FIX_VALIDATE_COMMANDS: 'npm run lint:fix && npm run test',
  INSTALL_DEPS_COMMAND: 'npm install',
};

/** A minimal imported-template tree exercising every placeholder site. */
function writeTemplateFixture(root: string): void {
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    [
      '{',
      '  "markerPrefix": "{{PROJECT_MARKER_PREFIX}}",',
      '  "trustedMarkerActors": ["{{TRUSTED_MARKER_ACTOR}}"],',
      '  "commands": {',
      '    "install-deps": "{{INSTALL_DEPS_COMMAND}}",',
      '    "fix-validate": "{{FIX_VALIDATE_COMMANDS}}",',
      '    "pre-push-validate": "{{PRE_PUSH_VALIDATE_COMMANDS}}",',
      '    "post-fix-validate": "{{POST_FIX_VALIDATE_COMMANDS}}"',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  // #3291: the real idd-skill repo's own manifest does NOT include a
  // top-level README.md (only `profiles/*/README.md` -- an adopter's own
  // pre-existing README is never onboarding-managed), so a fixture file
  // meant to exercise `--substitute`'s CLI path (which now scopes to the
  // running CLI's own manifest target-path set) must sit at a REAL
  // manifest path. `docs/index.md` is one, and reads naturally as prose.
  mkdirSync(join(root, 'docs'), { recursive: true });
  writeFileSync(
    join(root, 'docs', 'index.md'),
    '# {{REPO_NAME}}\n\nWorktree example: ../{{REPO_NAME}}.issue-1-fix\n',
  );
}

/** Snapshot every file's bytes so byte-identity can be asserted later. */
function snapshotTree(root: string): Map<string, Buffer> {
  const snapshot = new Map<string, Buffer>();
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const absolute = join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(absolute);
      } else if (entry.isFile()) {
        snapshot.set(absolute, readFileSync(absolute));
      }
    }
  };
  walk(root);
  return snapshot;
}

function assertTreeUnchanged(root: string, before: Map<string, Buffer>): void {
  const after = snapshotTree(root);
  assert.deepEqual(
    [...after.keys()].sort(),
    [...before.keys()].sort(),
    'file set changed',
  );
  for (const [file, bytes] of before) {
    assert.ok(after.get(file)?.equals(bytes), `file changed: ${file}`);
  }
}

// ---------------------------------------------------------------------------
// Drift guard against idd-template/docs/onboarding/placeholders.md
// ---------------------------------------------------------------------------

test('the placeholder set matches the onboarding reference table exactly', () => {
  const doc = readFileSync(PLACEHOLDERS_DOC, 'utf8');
  const rows = [
    ...doc.matchAll(/^\| `\{\{([A-Z0-9_]+)\}\}`\s+\| (.+?)\s+\|/gmu),
  ];
  const documented = rows.map((row) => row[1]);
  assert.deepEqual(
    ONBOARDING_PLACEHOLDERS.map((entry) => entry.name),
    documented,
    'ONBOARDING_PLACEHOLDERS must match the "Final placeholder meanings" table order',
  );
  // No-op rule drift: exactly the placeholders whose documented meaning is
  // a command row may take the no-op value `true`.
  for (const row of rows) {
    const name = String(row[1] ?? '');
    const meaning = String(row[2] ?? '');
    const entry = ONBOARDING_PLACEHOLDERS.find((item) => item.name === name);
    assert.ok(entry, `undocumented placeholder ${name}`);
    assert.equal(
      entry.kind,
      /command/iu.test(meaning) ? 'command' : 'identity',
      `kind for ${name} must follow the documented meaning`,
    );
  }
});

test('the marker-prefix pattern matches the documented constraint', () => {
  const doc = readFileSync(PLACEHOLDERS_DOC, 'utf8');
  assert.ok(
    doc.includes(MARKER_PREFIX_PATTERN.source),
    'placeholders.md must document the same validation pattern',
  );
});

// ---------------------------------------------------------------------------
// Derivations
// ---------------------------------------------------------------------------

test('parseRemoteRepoRef handles https, ssh, and scp-like remote forms', () => {
  const expected = { owner: 'kurone-kito', repo: 'idd-skill' };
  assert.deepEqual(
    parseRemoteRepoRef('https://github.com/kurone-kito/idd-skill.git'),
    expected,
  );
  assert.deepEqual(
    parseRemoteRepoRef('https://github.com/kurone-kito/idd-skill'),
    expected,
  );
  assert.deepEqual(
    parseRemoteRepoRef('ssh://git@github.com/kurone-kito/idd-skill.git'),
    expected,
  );
  assert.deepEqual(
    parseRemoteRepoRef('git@github.com:kurone-kito/idd-skill.git'),
    expected,
  );
  // A trailing slash must not defeat the `.git` strip.
  assert.deepEqual(
    parseRemoteRepoRef('https://github.com/kurone-kito/idd-skill.git/'),
    expected,
  );
  // Deeper paths (GitLab subgroups, Azure `_git`) yield no owner rather
  // than guessing a wrong segment.
  assert.deepEqual(
    parseRemoteRepoRef('https://gitlab.com/group/sub/repo.git'),
    {
      owner: null,
      repo: 'repo',
    },
  );
  assert.deepEqual(
    parseRemoteRepoRef('https://dev.azure.com/org/project/_git/repo'),
    { owner: null, repo: 'repo' },
  );
  assert.equal(parseRemoteRepoRef('not a url'), null);
  assert.equal(parseRemoteRepoRef('https://github.com/idd-skill'), null);
  assert.equal(parseRemoteRepoRef(''), null);
  assert.equal(parseRemoteRepoRef(null), null);
});

test('deriveMarkerPrefix normalizes to the documented pattern or fails closed', () => {
  assert.equal(deriveMarkerPrefix('My_App.2024'), 'my-app-2024');
  assert.equal(deriveMarkerPrefix('idd-skill'), 'idd-skill');
  assert.equal(deriveMarkerPrefix('123-repo'), 'repo');
  assert.equal(
    deriveMarkerPrefix('a-very-long-repository-name-that-exceeds-limits'),
    'a-very-long-repository-name-that',
  );
  assert.equal(deriveMarkerPrefix('!!!'), null);
  assert.equal(deriveMarkerPrefix('a'), null);
  assert.equal(deriveMarkerPrefix(''), null);
  for (const derived of ['my-app-2024', 'repo']) {
    assert.match(derived, MARKER_PREFIX_PATTERN);
  }
});

test('deriveInstallDepsCommand follows the documented evidence table', () => {
  const cases: {
    files: Record<string, string>;
    expected: string | null;
  }[] = [
    {
      files: { 'pnpm-lock.yaml': '', 'package.json': '{}' },
      expected: 'pnpm install',
    },
    {
      files: { 'package.json': '{"packageManager":"npm@10.0.0"}' },
      expected: 'npm install',
    },
    // Bare package.json without signals: do not infer npm install.
    { files: { 'package.json': '{}' }, expected: null },
    {
      files: { 'requirements.txt': 'requests\n' },
      expected: 'pip install -r requirements.txt',
    },
    {
      files: { 'pyproject.toml': '[tool.poetry]\nname = "x"\n' },
      expected: 'poetry install',
    },
    // Dotted sub-tables are the common real-world pyproject shape.
    {
      files: { 'pyproject.toml': '[tool.hatch.envs.default]\ndeps = []\n' },
      expected: 'hatch env create',
    },
    // Exactly one supported lockfile counts even without a package.json.
    { files: { 'pnpm-lock.yaml': '' }, expected: 'pnpm install' },
    // Both Python workflows: confirm with the operator, do not guess.
    {
      files: { 'pyproject.toml': '[tool.pdm]\n', 'requirements.txt': '' },
      expected: null,
    },
    { files: { 'go.mod': 'module x\n' }, expected: 'go mod download' },
    {
      files: { Gemfile: 'source "https://rubygems.org"\n' },
      expected: 'bundle install',
    },
    // No standard dependency tooling at all: the documented no-op.
    { files: {}, expected: 'true' },
  ];
  for (const { files, expected } of cases) {
    const root = makeFixtureDir();
    for (const [name, content] of Object.entries(files)) {
      writeFileSync(join(root, name), content);
    }
    assert.equal(
      deriveInstallDepsCommand(root),
      expected,
      `files: ${Object.keys(files).join(', ') || '(none)'}`,
    );
  }
});

test('deriveValidateCommands reads Node project scripts with the detected pm', () => {
  const root = makeFixtureDir();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({
      scripts: { 'lint:fix': 'x', lint: 'x', test: 'x' },
    }),
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  // The post-fix superset deduplicates the shared `lint` step.
  assert.deepEqual(deriveValidateCommands(root), {
    fixValidate: 'pnpm run lint:fix && pnpm run lint',
    prePushValidate: 'pnpm run lint && pnpm run test',
    postFixValidate: 'pnpm run lint:fix && pnpm run lint && pnpm run test',
  });
});

test('deriveValidateCommands fails closed when the package manager is unknown', () => {
  // Ambiguous evidence (two lockfiles) must not silently fall back to
  // npm — the same rule the install-command derivation applies.
  const root = makeFixtureDir();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'lint:fix': 'x', lint: 'x', test: 'x' } }),
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  writeFileSync(join(root, 'yarn.lock'), '');
  assert.deepEqual(deriveValidateCommands(root), {
    fixValidate: null,
    prePushValidate: null,
    postFixValidate: null,
  });
});

test('deriveValidateCommands uses fixed rows for go and the no-op for bare trees', () => {
  const goRoot = makeFixtureDir();
  writeFileSync(join(goRoot, 'go.mod'), 'module x\n');
  assert.deepEqual(deriveValidateCommands(goRoot), {
    fixValidate: 'go fmt ./...',
    prePushValidate: 'go vet ./... && go test ./...',
    postFixValidate: 'go fmt ./... && go vet ./... && go test ./...',
  });

  const bareRoot = makeFixtureDir();
  assert.deepEqual(deriveValidateCommands(bareRoot), {
    fixValidate: 'true',
    prePushValidate: 'true',
    postFixValidate: 'true',
  });

  // Recognized-but-unmapped tooling (plain pyproject) stays unresolved.
  const pyRoot = makeFixtureDir();
  writeFileSync(join(pyRoot, 'pyproject.toml'), '[project]\nname = "x"\n');
  assert.deepEqual(deriveValidateCommands(pyRoot), {
    fixValidate: null,
    prePushValidate: null,
    postFixValidate: null,
  });
});

function writeExistingCommandsConfig(
  root: string,
  commands: Record<string, string>,
): void {
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    JSON.stringify({ commands }),
  );
}

test('deriveValidateCommands prefers an existing populated commands table on re-import (#2222)', () => {
  const root = makeFixtureDir();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'lint:fix': 'x', lint: 'x', test: 'x' } }),
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  writeExistingCommandsConfig(root, {
    'fix-validate': 'npx biome check --write',
    'pre-push-validate': 'npx biome check',
    'post-fix-validate': 'npx biome check --write',
  });
  // The heuristic would derive pnpm lint:fix/lint/test rows; the existing
  // deliberately customized table wins for every row it sets.
  assert.deepEqual(deriveValidateCommands(root), {
    fixValidate: 'npx biome check --write',
    prePushValidate: 'npx biome check',
    postFixValidate: 'npx biome check --write',
  });
});

test('deriveValidateCommands falls back to the heuristic only for rows the existing table leaves unset', () => {
  const root = makeFixtureDir();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'lint:fix': 'x', lint: 'x', test: 'x' } }),
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  writeExistingCommandsConfig(root, {
    'fix-validate': 'npx biome check --write',
  });
  assert.deepEqual(deriveValidateCommands(root), {
    fixValidate: 'npx biome check --write',
    prePushValidate: 'pnpm run lint && pnpm run test',
    postFixValidate: 'pnpm run lint:fix && pnpm run lint && pnpm run test',
  });
});

test('deriveValidateCommands treats an unsubstituted placeholder row as unset, not as an existing value', () => {
  const root = makeFixtureDir();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'lint:fix': 'x', lint: 'x', test: 'x' } }),
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  // A freshly imported tree before --substitute has run still carries the
  // raw template tokens — those must not be read back as real commands.
  writeExistingCommandsConfig(root, {
    'fix-validate': '{{FIX_VALIDATE_COMMANDS}}',
    'pre-push-validate': '{{PRE_PUSH_VALIDATE_COMMANDS}}',
    'post-fix-validate': '{{POST_FIX_VALIDATE_COMMANDS}}',
  });
  assert.deepEqual(deriveValidateCommands(root), {
    fixValidate: 'pnpm run lint:fix && pnpm run lint',
    prePushValidate: 'pnpm run lint && pnpm run test',
    postFixValidate: 'pnpm run lint:fix && pnpm run lint && pnpm run test',
  });
});

test('deriveValidateCommands preserves a row that merely has the same doubled-brace shape as an onboarding token but is not one of ours (#2254 review)', () => {
  const root = makeFixtureDir();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'lint:fix': 'x', lint: 'x', test: 'x' } }),
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  // An adopter's own downstream template syntax, unrelated to this
  // onboarding flow's seven known placeholder tokens -- must survive
  // as a real existing value, not be discarded as unresolved residue.
  writeExistingCommandsConfig(root, {
    'fix-validate': '{{CI_COMMAND}}',
  });
  assert.deepEqual(deriveValidateCommands(root), {
    fixValidate: '{{CI_COMMAND}}',
    prePushValidate: 'pnpm run lint && pnpm run test',
    postFixValidate: 'pnpm run lint:fix && pnpm run lint && pnpm run test',
  });
});

test('deriveValidateCommands ignores a missing, empty, or unparseable commands table', () => {
  const goRoot = makeFixtureDir();
  writeFileSync(join(goRoot, 'go.mod'), 'module x\n');
  writeExistingCommandsConfig(goRoot, {});
  assert.deepEqual(deriveValidateCommands(goRoot), {
    fixValidate: 'go fmt ./...',
    prePushValidate: 'go vet ./... && go test ./...',
    postFixValidate: 'go fmt ./... && go vet ./... && go test ./...',
  });

  const malformedRoot = makeFixtureDir();
  writeFileSync(join(malformedRoot, 'go.mod'), 'module x\n');
  mkdirSync(join(malformedRoot, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(malformedRoot, '.github', 'idd', 'config.json'),
    '{ not valid json',
  );
  assert.deepEqual(deriveValidateCommands(malformedRoot), {
    fixValidate: 'go fmt ./...',
    prePushValidate: 'go vet ./... && go test ./...',
    postFixValidate: 'go fmt ./... && go vet ./... && go test ./...',
  });

  // A valid JSON document can still parse to a non-object root (`null`, a
  // bare number/string, or an array) -- must not throw on property access.
  for (const nonObjectRoot of ['null', '42', '"just a string"', '[1, 2]']) {
    const root = makeFixtureDir();
    writeFileSync(join(root, 'go.mod'), 'module x\n');
    mkdirSync(join(root, '.github', 'idd'), { recursive: true });
    writeFileSync(join(root, '.github', 'idd', 'config.json'), nonObjectRoot);
    assert.deepEqual(
      deriveValidateCommands(root),
      {
        fixValidate: 'go fmt ./...',
        prePushValidate: 'go vet ./... && go test ./...',
        postFixValidate: 'go fmt ./... && go vet ./... && go test ./...',
      },
      `config.json root: ${nonObjectRoot}`,
    );
  }
});

test('a first-time onboarding (no existing commands table) still derives from package.json exactly as before', () => {
  const root = makeFixtureDir();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'lint:fix': 'x', lint: 'x', test: 'x' } }),
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  assert.deepEqual(deriveValidateCommands(root), {
    fixValidate: 'pnpm run lint:fix && pnpm run lint',
    prePushValidate: 'pnpm run lint && pnpm run test',
    postFixValidate: 'pnpm run lint:fix && pnpm run lint && pnpm run test',
  });
});

test('resolvePlaceholderValues re-import: existing config commands win, an explicit flag still overrides them', () => {
  const root = makeFixtureDir();
  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ scripts: { 'lint:fix': 'x', lint: 'x', test: 'x' } }),
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
  writeExistingCommandsConfig(root, {
    'fix-validate': 'npx biome check --write',
    'pre-push-validate': 'npx biome check',
    'post-fix-validate': 'npx biome check --write',
  });
  const resolution = resolvePlaceholderValues(
    root,
    { PRE_PUSH_VALIDATE_COMMANDS: 'npm run ci' },
    { readRemoteUrl: () => null },
  );
  assert.deepEqual(resolution.values.FIX_VALIDATE_COMMANDS, {
    value: 'npx biome check --write',
    source: 'derived',
  });
  assert.deepEqual(resolution.values.PRE_PUSH_VALIDATE_COMMANDS, {
    value: 'npm run ci',
    source: 'flag',
  });
  assert.deepEqual(resolution.values.POST_FIX_VALIDATE_COMMANDS, {
    value: 'npx biome check --write',
    source: 'derived',
  });
});

test('readExistingCommandsTable is a generic commands-table reader (not scoped to the three validate rows)', () => {
  const root = makeFixtureDir();
  writeExistingCommandsConfig(root, {
    'install-deps': 'npm install',
    'fix-validate': 'npx biome check --write',
  });
  // deriveValidateCommands only reads the three keys it needs from this;
  // the #2222 restore-scope boundary is enforced in
  // restoreExistingCommandsTable below, not here.
  assert.deepEqual(readExistingCommandsTable(root), {
    'install-deps': 'npm install',
    'fix-validate': 'npx biome check --write',
  });
});

test('restoreExistingCommandsTable restores install-deps like the validate rows (#3959)', () => {
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    JSON.stringify({
      commands: {
        'install-deps': '{{INSTALL_DEPS_COMMAND}}',
        'fix-validate': '{{FIX_VALIDATE_COMMANDS}}',
      },
    }),
  );
  restoreExistingCommandsTable(root, {
    'install-deps': 'npm install (customized)',
    'fix-validate': 'npx biome check --write',
  });
  const restored = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as { commands: Record<string, string> };
  assert.equal(restored.commands['fix-validate'], 'npx biome check --write');
  // install-deps is restored from the snapshot, the same as the validate
  // rows: a customized operator value survives the forced re-import.
  assert.equal(restored.commands['install-deps'], 'npm install (customized)');
});

test('readExistingCommandsTable drops a placeholder install-deps value, so a re-import leaves the token for --substitute (#3959)', () => {
  const root = makeFixtureDir();
  writeExistingCommandsConfig(root, {
    'install-deps': '{{INSTALL_DEPS_COMMAND}}',
  });
  // The snapshot is null: a row that is still the raw placeholder is not a
  // customized value, so there is nothing to restore.
  assert.equal(readExistingCommandsTable(root), null);
});

// --- #2671: untrusted-labeler guard-workflow generation --------------------

function writeLabelsConfig(
  root: string,
  labels: Record<string, unknown>,
): void {
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    JSON.stringify({ labels }),
  );
}

test('planUntrustedLabelerGuardWorkflow is a no-op when untrustedLabelerLogins is absent (#2671)', () => {
  const root = makeFixtureDir();
  const plan = planUntrustedLabelerGuardWorkflow(root);
  assert.equal(plan.path, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH);
  assert.deepEqual(plan.untrustedLabelerLogins, []);
  assert.equal(plan.content, null);
  assert.equal(
    applyUntrustedLabelerGuardPlan(root, plan),
    false,
    'a null-content plan must never write',
  );
  assert.equal(
    existsSync(join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH)),
    false,
  );
});

test('planUntrustedLabelerGuardWorkflow is a no-op when untrustedLabelerLogins is empty (#2671)', () => {
  const root = makeFixtureDir();
  writeLabelsConfig(root, { untrustedLabelerLogins: [] });
  const plan = planUntrustedLabelerGuardWorkflow(root);
  assert.equal(plan.content, null);
});

test('planUntrustedLabelerGuardWorkflow generates the guard workflow for non-empty declared logins (#2671)', () => {
  const root = makeFixtureDir();
  writeLabelsConfig(root, {
    untrustedLabelerLogins: ['some-labeler-bot[bot]', 'another-bot[bot]'],
  });
  const plan = planUntrustedLabelerGuardWorkflow(root);
  assert.deepEqual(plan.untrustedLabelerLogins, [
    'some-labeler-bot[bot]',
    'another-bot[bot]',
  ]);
  assert.ok(plan.content !== null);
  assert.match(
    plan.content ?? '',
    /contains\(fromJSON\('\["some-labeler-bot\[bot\]","another-bot\[bot\]"\]'\), github\.event\.sender\.login\)/,
  );
  // Default label names, since none were configured.
  assert.match(plan.content ?? '', /github\.event\.label\.name == 'roadmap'/);
  assert.match(
    plan.content ?? '',
    /github\.event\.label\.name == 'status:blocked-by-human'/,
  );
  assert.match(
    plan.content ?? '',
    /github\.event\.label\.name == 'status:needs-decision'/,
  );
  // #4109: the authoring-only label is a reserved name too, so an untrusted
  // labeler cannot silently remove an issue from Discover.
  assert.match(
    plan.content ?? '',
    /github\.event\.label\.name == 'status:authoring-only'/,
  );
  // #4959: the default confirmation label is reserved too, even with no
  // autoDecide block configured, since Discover hides an issue carrying it.
  assert.match(
    plan.content ?? '',
    /github\.event\.label\.name == 'status:needs-confirmation'/,
  );
  assert.match(
    plan.content ?? '',
    /export GH_HOST="\$\{GITHUB_SERVER_URL#https:\/\/\}"/,
  );
  assert.match(plan.content ?? '', /export GH_HOST="\$\{GH_HOST#http:\/\/\}"/);

  assert.equal(applyUntrustedLabelerGuardPlan(root, plan), true);
  const written = readFileSync(
    join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH),
    'utf8',
  );
  assert.equal(written, plan.content);
});

test('planUntrustedLabelerGuardWorkflow substitutes custom (non-default) label names (#2671)', () => {
  const root = makeFixtureDir();
  writeLabelsConfig(root, {
    roadmapLabelName: 'epic',
    blockedByHumanLabelName: 'blocked:human',
    needsDecisionLabelName: 'needs:decision',
    authoringOnlyLabelName: 'triage:authoring-only',
    untrustedLabelerLogins: ['triage-bot[bot]'],
  });
  const plan = planUntrustedLabelerGuardWorkflow(root);
  assert.match(plan.content ?? '', /github\.event\.label\.name == 'epic'/);
  assert.match(
    plan.content ?? '',
    /github\.event\.label\.name == 'triage:authoring-only'/,
  );
  assert.match(
    plan.content ?? '',
    /github\.event\.label\.name == 'blocked:human'/,
  );
  assert.match(
    plan.content ?? '',
    /github\.event\.label\.name == 'needs:decision'/,
  );
  assert.doesNotMatch(plan.content ?? '', /'roadmap'/);
});

function writeGuardConfig(root: string, config: Record<string, unknown>): void {
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    JSON.stringify(config),
  );
}

test('planUntrustedLabelerGuardWorkflow substitutes a configured autoDecide.confirmationLabelName (#4959)', () => {
  const root = makeFixtureDir();
  writeGuardConfig(root, {
    labels: { untrustedLabelerLogins: ['triage-bot[bot]'] },
    autoDecide: { confirmationLabelName: 'triage:confirm' },
  });
  const plan = planUntrustedLabelerGuardWorkflow(root);
  assert.match(
    plan.content ?? '',
    /github\.event\.label\.name == 'triage:confirm'/,
  );
  assert.doesNotMatch(plan.content ?? '', /'status:needs-confirmation'/);
  // The four labels.* names stay in the reserved set next to the override.
  for (const name of [
    'roadmap',
    'status:blocked-by-human',
    'status:needs-decision',
    'status:authoring-only',
  ]) {
    assert.ok(
      (plan.content ?? '').includes(`github.event.label.name == '${name}'`),
      `expected ${name} to stay reserved`,
    );
  }
  // The header names the autoDecide key as a source next to labels.*.
  assert.match(plan.content ?? '', /`autoDecide\.confirmationLabelName`/);
});

test('planUntrustedLabelerGuardWorkflow rejects a control character in a configured autoDecide.confirmationLabelName (#4959)', () => {
  // Normalization keeps any name with a non-whitespace character, so the
  // raw value reaches the generator, which must refuse it by key.
  const root = makeFixtureDir();
  writeGuardConfig(root, {
    labels: { untrustedLabelerLogins: ['bot[bot]'] },
    autoDecide: {
      confirmationLabelName: 'status:x\npermissions:\n  contents: write',
    },
  });
  assert.throws(
    () => planUntrustedLabelerGuardWorkflow(root),
    /autoDecide\.confirmationLabelName must not contain control characters/,
  );
});

test('planUntrustedLabelerGuardWorkflow is a no-op without untrustedLabelerLogins even when a confirmation label is configured (#4959)', () => {
  const root = makeFixtureDir();
  writeGuardConfig(root, {
    autoDecide: { confirmationLabelName: 'triage:confirm' },
  });
  const plan = planUntrustedLabelerGuardWorkflow(root);
  assert.equal(plan.content, null);
  assert.equal(applyUntrustedLabelerGuardPlan(root, plan), false);
  assert.equal(
    existsSync(join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH)),
    false,
  );
});

test('planUntrustedLabelerGuardWorkflow is idempotent against an unchanged config (#2671)', () => {
  const root = makeFixtureDir();
  writeLabelsConfig(root, { untrustedLabelerLogins: ['repeat-bot[bot]'] });
  const first = planUntrustedLabelerGuardWorkflow(root);
  applyUntrustedLabelerGuardPlan(root, first);
  const firstContent = readFileSync(
    join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH),
    'utf8',
  );
  const second = planUntrustedLabelerGuardWorkflow(root);
  applyUntrustedLabelerGuardPlan(root, second);
  const secondContent = readFileSync(
    join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH),
    'utf8',
  );
  assert.equal(secondContent, firstContent);
});

test('applyUntrustedLabelerGuardPlan reports written: false on an unchanged rerun, not a spurious write (#2684 review)', () => {
  // Automation consuming this return value (or the CLI verdict's
  // top-level `written` field) to decide whether to commit would
  // otherwise attempt an empty commit on every idempotent rerun.
  const root = makeFixtureDir();
  writeLabelsConfig(root, { untrustedLabelerLogins: ['repeat-bot[bot]'] });
  const plan = planUntrustedLabelerGuardWorkflow(root);
  assert.equal(applyUntrustedLabelerGuardPlan(root, plan), true);
  const mtimeAfterFirstWrite = statSync(
    join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH),
  ).mtimeMs;
  const secondPlan = planUntrustedLabelerGuardWorkflow(root);
  assert.equal(applyUntrustedLabelerGuardPlan(root, secondPlan), false);
  assert.equal(
    statSync(join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH)).mtimeMs,
    mtimeAfterFirstWrite,
    'the file must not be rewritten when content is already identical',
  );
});

test('applyUntrustedLabelerGuardPlan refuses to write through a symlinked ancestor directory (#2684 review)', () => {
  const outsideRoot = trackedMkdtemp('idd-onboard-outside-');
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github'), { recursive: true });
  // .github/workflows itself is a symlink to an external directory --
  // mirrors the readTargetPolicyConfig .github/idd symlink test above.
  symlinkSync(outsideRoot, join(root, '.github', 'workflows'));
  const plan = {
    path: UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH,
    untrustedLabelerLogins: ['bot[bot]'],
    content: 'name: placeholder\n',
  };
  assert.throws(
    () => applyUntrustedLabelerGuardPlan(root, plan),
    /non-directory \(e\.g\. a symlink\) sits on its path/,
  );
  assert.equal(
    existsSync(join(outsideRoot, 'strip-untrusted-labels.yml')),
    false,
  );
});

test('applyUntrustedLabelerGuardPlan refuses to overwrite an existing symlinked leaf (#2684 review)', () => {
  const outsideFile = join(trackedMkdtemp('idd-onboard-outside-'), 'evil.yml');
  writeFileSync(outsideFile, 'name: pre-existing\n');
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'workflows'), { recursive: true });
  symlinkSync(outsideFile, join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH));
  const plan = {
    path: UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH,
    untrustedLabelerLogins: ['bot[bot]'],
    content: 'name: placeholder\n',
  };
  assert.throws(
    () => applyUntrustedLabelerGuardPlan(root, plan),
    /non-plain-file entry/,
  );
  assert.equal(readFileSync(outsideFile, 'utf8'), 'name: pre-existing\n');
});

test('applyUntrustedLabelerGuardPlan rejects an unsafe plan.path (absolute or traversing), independent of any symlink (#2684 review)', () => {
  // Every current caller only ever passes the
  // UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH constant, but this function is
  // exported and plan.path is not otherwise type-constrained -- a future
  // misuse (or direct call) with an absolute or `..`-traversing path
  // must fail closed even with no symlink involved at all.
  const root = makeFixtureDir();
  for (const unsafePath of ['/etc/evil.yml', '../evil.yml', '..\\evil.yml']) {
    assert.throws(
      () =>
        applyUntrustedLabelerGuardPlan(root, {
          path: unsafePath,
          untrustedLabelerLogins: ['bot[bot]'],
          content: 'name: placeholder\n',
        }),
      /refusing to write an unsafe path/,
      `expected ${JSON.stringify(unsafePath)} to be rejected`,
    );
  }
});

test('buildUntrustedLabelerGuardWorkflowContent escapes an embedded single quote in a label name (#2671)', () => {
  const content = buildUntrustedLabelerGuardWorkflowContent({
    roadmapLabelName: "adopter's-roadmap",
    blockedByHumanLabelName: 'status:blocked-by-human',
    needsDecisionLabelName: 'status:needs-decision',
    authoringOnlyLabelName: 'status:authoring-only',
    confirmationLabelName: 'status:needs-confirmation',
    untrustedLabelerLogins: ['bot[bot]'],
  });
  assert.match(content, /github\.event\.label\.name == 'adopter''s-roadmap'/);
});

test('buildUntrustedLabelerGuardWorkflowContent escapes an embedded single quote in the confirmation label name (#4959)', () => {
  const content = buildUntrustedLabelerGuardWorkflowContent({
    roadmapLabelName: 'roadmap',
    blockedByHumanLabelName: 'status:blocked-by-human',
    needsDecisionLabelName: 'status:needs-decision',
    authoringOnlyLabelName: 'status:authoring-only',
    confirmationLabelName: "adopter's-confirmation",
    untrustedLabelerLogins: ['bot[bot]'],
  });
  assert.match(
    content,
    /github\.event\.label\.name == 'adopter''s-confirmation'/,
  );
});

test('buildUntrustedLabelerGuardWorkflowContent rejects a confirmation label name containing a newline, a C1 control character, or a Unicode line/paragraph separator (#4959)', () => {
  // The confirmation label name is interpolated into the same `if: |-`
  // block scalar as the labels.* names, so it gets the same rejection, and
  // the error names its autoDecide key.
  for (const injected of ['\n', '\x85', ' ', ' ']) {
    assert.throws(
      () =>
        buildUntrustedLabelerGuardWorkflowContent({
          roadmapLabelName: 'roadmap',
          blockedByHumanLabelName: 'status:blocked-by-human',
          needsDecisionLabelName: 'status:needs-decision',
          authoringOnlyLabelName: 'status:authoring-only',
          confirmationLabelName: `status:needs-confirmation${injected}permissions:`,
          untrustedLabelerLogins: ['bot[bot]'],
        }),
      /autoDecide\.confirmationLabelName must not contain control characters/,
      `expected ${JSON.stringify(injected)} to be rejected`,
    );
  }
});

test('buildUntrustedLabelerGuardWorkflowContent rejects a label name containing a newline (YAML/permissions-injection guard, #2671 review)', () => {
  // A raw newline would otherwise break out of the `if: |-` block scalar
  // and let an attacker-controlled labels.* value inject arbitrary
  // top-level YAML (e.g. a second `permissions:` block) into the
  // generated workflow file. Quote-doubling alone does not stop this;
  // control characters must be rejected outright.
  assert.throws(
    () =>
      buildUntrustedLabelerGuardWorkflowContent({
        roadmapLabelName: 'roadmap\npermissions:\n  contents: write\nfoo:',
        blockedByHumanLabelName: 'status:blocked-by-human',
        needsDecisionLabelName: 'status:needs-decision',
        authoringOnlyLabelName: 'status:authoring-only',
        confirmationLabelName: 'status:needs-confirmation',
        untrustedLabelerLogins: ['bot[bot]'],
      }),
    /labels\.roadmapLabelName must not contain control characters/,
  );
});

test('buildUntrustedLabelerGuardWorkflowContent rejects an authoring-only label name containing a newline (#4109)', () => {
  // The authoring-only name is interpolated into the same `if: |-` block
  // scalar as the other reserved names, so it gets the same rejection.
  assert.throws(
    () =>
      buildUntrustedLabelerGuardWorkflowContent({
        roadmapLabelName: 'roadmap',
        blockedByHumanLabelName: 'status:blocked-by-human',
        needsDecisionLabelName: 'status:needs-decision',
        authoringOnlyLabelName:
          'status:authoring-only\npermissions:\n  contents: write',
        confirmationLabelName: 'status:needs-confirmation',
        untrustedLabelerLogins: ['bot[bot]'],
      }),
    /labels\.authoringOnlyLabelName must not contain control characters/,
  );
});

test('buildUntrustedLabelerGuardWorkflowContent rejects a label name containing a C1 control character or a Unicode line/paragraph separator (#2684 review)', () => {
  // YAML 1.1 treats NEL/C1 (\x80-\x9f) and U+2028/U+2029 as line breaks
  // too, so the same `if: |-` block-scalar breakout applies to these,
  // not only ASCII C0/DEL.
  for (const injected of ['\x85', '\u2028', '\u2029']) {
    assert.throws(
      () =>
        buildUntrustedLabelerGuardWorkflowContent({
          roadmapLabelName: `roadmap${injected}permissions:`,
          blockedByHumanLabelName: 'status:blocked-by-human',
          needsDecisionLabelName: 'status:needs-decision',
          authoringOnlyLabelName: 'status:authoring-only',
          confirmationLabelName: 'status:needs-confirmation',
          untrustedLabelerLogins: ['bot[bot]'],
        }),
      /labels\.roadmapLabelName must not contain control characters/,
      `expected ${JSON.stringify(injected)} to be rejected`,
    );
  }
});

test('buildUntrustedLabelerGuardWorkflowContent safely escapes a control character inside an untrustedLabelerLogins entry (#2671 review)', () => {
  // JSON.stringify already renders a control character as a short escape
  // (e.g. "\r" -> the two characters backslash + "r"), so the serialized
  // logins blob this function embeds never contains a raw control byte --
  // unlike the reserved label-name fields above, which are interpolated as
  // raw strings and do need the explicit rejection this test's sibling
  // above covers.
  const content = buildUntrustedLabelerGuardWorkflowContent({
    roadmapLabelName: 'roadmap',
    blockedByHumanLabelName: 'status:blocked-by-human',
    needsDecisionLabelName: 'status:needs-decision',
    authoringOnlyLabelName: 'status:authoring-only',
    confirmationLabelName: 'status:needs-confirmation',
    untrustedLabelerLogins: ['bot\r[bot]'],
  });
  assert.match(content, /contains\(fromJSON\('\["bot\\r\[bot\]"\]'\)/);
  assert.doesNotMatch(content, /\r/);
});

test('bin/idd-onboard.mjs --substitute fails closed (exit 2) on a control character in a configured label name (#2671 review)', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const configPath = join(root, '.github', 'idd', 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
    string,
    unknown
  >;
  config.labels = {
    roadmapLabelName: 'roadmap\npermissions:\n  contents: write\nfoo:',
    untrustedLabelerLogins: ['bot[bot]'],
  };
  writeFileSync(configPath, JSON.stringify(config));
  const before = snapshotTree(root);
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--substitute',
        '--target',
        root,
        ...CLI_OVERRIDE_FLAGS,
        '--allow-root',
        tmpdir(),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(
      String(failed.stderr),
      /labels\.roadmapLabelName must not contain control characters/,
    );
  }
  assert.equal(
    existsSync(join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH)),
    false,
  );
  assertTreeUnchanged(root, before);
});

test('restoreExistingCommandsTable only rewrites a row still holding the raw placeholder token', () => {
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    JSON.stringify({
      commands: {
        // Source already provided a real value for this key (no
        // placeholder site) — restoring must not clobber it.
        'fix-validate': 'go fmt ./...',
        'pre-push-validate': '{{PRE_PUSH_VALIDATE_COMMANDS}}',
      },
    }),
  );
  restoreExistingCommandsTable(root, {
    'fix-validate': 'npx biome check --write',
    'pre-push-validate': 'npx biome check',
  });
  const result = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as { commands: Record<string, string> };
  assert.equal(result.commands['fix-validate'], 'go fmt ./...');
  assert.equal(result.commands['pre-push-validate'], 'npx biome check');
});

test('restoreExistingCommandsTable is a no-op for a null/empty snapshot or a missing config.json', () => {
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  const configPath = join(root, '.github', 'idd', 'config.json');
  writeFileSync(
    configPath,
    JSON.stringify({
      commands: { 'fix-validate': '{{FIX_VALIDATE_COMMANDS}}' },
    }),
  );
  const before = readFileSync(configPath, 'utf8');
  restoreExistingCommandsTable(root, null);
  restoreExistingCommandsTable(root, {});
  assert.equal(readFileSync(configPath, 'utf8'), before);

  const noConfigRoot = makeFixtureDir();
  // Must not throw when .github/idd/config.json does not exist at all.
  restoreExistingCommandsTable(noConfigRoot, { 'fix-validate': 'x' });
  assert.equal(existsSync(join(noConfigRoot, '.github', 'idd')), false);
});

test('readExistingCommandsTable and restoreExistingCommandsTable never follow a symlinked config.json out of the target (#2254 review)', () => {
  const outsideRoot = makeFixtureDir();
  const outsideConfigPath = join(outsideRoot, 'secret-config.json');
  writeFileSync(
    outsideConfigPath,
    JSON.stringify({ commands: { 'fix-validate': 'leaked-secret-command' } }),
  );

  const targetRoot = makeFixtureDir();
  mkdirSync(join(targetRoot, '.github', 'idd'), { recursive: true });
  const symlinkPath = join(targetRoot, '.github', 'idd', 'config.json');
  symlinkSync(outsideConfigPath, symlinkPath);

  // A symlinked config.json is treated as absent, never followed to read
  // content from outside the target tree.
  assert.equal(readExistingCommandsTable(targetRoot), null);

  // Nor written through: restoring must not touch the outside file, and
  // must leave the symlink itself untouched too.
  restoreExistingCommandsTable(targetRoot, { 'fix-validate': 'restored' });
  assert.equal(
    readFileSync(outsideConfigPath, 'utf8'),
    JSON.stringify({ commands: { 'fix-validate': 'leaked-secret-command' } }),
  );
  assert.ok(lstatSync(symlinkPath).isSymbolicLink());
});

test('readExistingCommandsTable and restoreExistingCommandsTable never follow a symlinked ancestor directory either (#2254 review)', () => {
  const outsideRoot = makeFixtureDir();
  writeFileSync(
    join(outsideRoot, 'config.json'),
    JSON.stringify({ commands: { 'fix-validate': 'leaked-secret-command' } }),
  );

  const targetRoot = makeFixtureDir();
  mkdirSync(join(targetRoot, '.github'), { recursive: true });
  // .github/idd itself is a symlink to an external directory -- a plain
  // fileExists lstat on the leaf config.json alone would not catch this,
  // since the leaf lstat follows the symlinked parent to resolve its path.
  symlinkSync(outsideRoot, join(targetRoot, '.github', 'idd'));

  assert.equal(readExistingCommandsTable(targetRoot), null);

  restoreExistingCommandsTable(targetRoot, { 'fix-validate': 'restored' });
  assert.equal(
    readFileSync(join(outsideRoot, 'config.json'), 'utf8'),
    JSON.stringify({ commands: { 'fix-validate': 'leaked-secret-command' } }),
  );
  assert.ok(lstatSync(join(targetRoot, '.github', 'idd')).isSymbolicLink());
});

// ---------------------------------------------------------------------------
// Resolution rules
// ---------------------------------------------------------------------------

test('resolvePlaceholderValues derives identity values from the git remote', () => {
  const root = makeFixtureDir();
  const resolution = resolvePlaceholderValues(
    root,
    {},
    { readRemoteUrl: () => 'git@github.com:trusted-user-a/My-App.git' },
  );
  // TRUSTED_MARKER_ACTOR is never auto-derived: the remote owner may be
  // an organization slug, not a login that posts markers.
  assert.deepEqual(resolution.unresolved, ['TRUSTED_MARKER_ACTOR']);
  assert.deepEqual(resolution.values.REPO_NAME, {
    value: 'My-App',
    source: 'derived',
  });
  assert.deepEqual(resolution.values.PROJECT_MARKER_PREFIX, {
    value: 'my-app',
    source: 'derived',
  });
  assert.equal(resolution.values.TRUSTED_MARKER_ACTOR, null);
  // Empty tree: command rows all take the documented no-op.
  assert.equal(resolution.values.INSTALL_DEPS_COMMAND?.value, 'true');
});

test('the marker prefix derives from an explicit --repo-name without a remote', () => {
  const root = makeFixtureDir();
  const resolution = resolvePlaceholderValues(
    root,
    { REPO_NAME: 'New_Name' },
    { readRemoteUrl: () => null },
  );
  assert.deepEqual(resolution.values.PROJECT_MARKER_PREFIX, {
    value: 'new-name',
    source: 'derived',
  });
  // ...and the flag also wins over a stale remote for the derivation.
  const renamed = resolvePlaceholderValues(
    root,
    { REPO_NAME: 'new-name' },
    { readRemoteUrl: () => 'git@github.com:owner/old-name.git' },
  );
  assert.equal(renamed.values.PROJECT_MARKER_PREFIX?.value, 'new-name');
});

test('unknown override keys are rejected instead of silently ignored', () => {
  const root = makeFixtureDir();
  assert.throws(
    () =>
      resolvePlaceholderValues(
        root,
        { REPONAME: 'typo' },
        {
          readRemoteUrl: () => null,
        },
      ),
    /unknown placeholder override: REPONAME/,
  );
});

test('resolvePlaceholderValues reports unresolved placeholders without evidence', () => {
  const root = makeFixtureDir();
  writeFileSync(join(root, 'package.json'), '{}');
  const resolution = resolvePlaceholderValues(
    root,
    {},
    { readRemoteUrl: () => null },
  );
  assert.deepEqual(resolution.unresolved, [
    'REPO_NAME',
    'PROJECT_MARKER_PREFIX',
    'TRUSTED_MARKER_ACTOR',
    'FIX_VALIDATE_COMMANDS',
    'PRE_PUSH_VALIDATE_COMMANDS',
    'POST_FIX_VALIDATE_COMMANDS',
    'INSTALL_DEPS_COMMAND',
  ]);
});

test('flag overrides win over derivation and are marked as flag-sourced', () => {
  const root = makeFixtureDir();
  const resolution = resolvePlaceholderValues(
    root,
    { REPO_NAME: 'renamed' },
    { readRemoteUrl: () => 'git@github.com:owner/original.git' },
  );
  assert.deepEqual(resolution.values.REPO_NAME, {
    value: 'renamed',
    source: 'flag',
  });
});

test('the no-op value true is rejected for identity placeholders', () => {
  const root = makeFixtureDir();
  assert.throws(
    () =>
      resolvePlaceholderValues(
        root,
        { REPO_NAME: 'true' },
        {
          readRemoteUrl: () => null,
        },
      ),
    /only valid for command placeholders/,
  );
  // ...and accepted for every command placeholder.
  const resolution = resolvePlaceholderValues(
    root,
    {
      ...ALL_OVERRIDES,
      FIX_VALIDATE_COMMANDS: 'true',
      PRE_PUSH_VALIDATE_COMMANDS: 'true',
      POST_FIX_VALIDATE_COMMANDS: 'true',
      INSTALL_DEPS_COMMAND: 'true',
    },
    { readRemoteUrl: () => null },
  );
  assert.deepEqual(resolution.unresolved, []);
});

test('an explicit marker prefix must satisfy the documented pattern', () => {
  const root = makeFixtureDir();
  assert.throws(
    () =>
      resolvePlaceholderValues(
        root,
        { PROJECT_MARKER_PREFIX: 'Bad_Prefix' },
        {
          readRemoteUrl: () => null,
        },
      ),
    /--marker-prefix must match/,
  );
});

test('values stay raw at resolution; JSON sites are escaped in the plan', () => {
  assert.equal(escapeJsonStringContent('trusted-user-a'), 'trusted-user-a');
  assert.equal(escapeJsonStringContent('a"b\\c'), 'a\\"b\\\\c');
  const root = makeFixtureDir();
  const resolution = resolvePlaceholderValues(
    root,
    { TRUSTED_MARKER_ACTOR: 'a"b' },
    { readRemoteUrl: () => null },
  );
  // Escaping is a property of the substitution site, applied per file in
  // buildSubstitutionPlan — the resolved value itself stays raw.
  assert.equal(resolution.values.TRUSTED_MARKER_ACTOR?.value, 'a"b');
});

test('command values containing quotes stay valid JSON and land raw in markdown', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  // A markdown command-table site next to the config.json site.
  writeFileSync(
    join(root, 'INSTALL.md'),
    '| **install-deps** | `{{INSTALL_DEPS_COMMAND}}` |\n',
  );
  const quotedCommand = 'npx cspell lint "**" --no-progress';
  const resolution = resolvePlaceholderValues(
    root,
    { ...ALL_OVERRIDES, INSTALL_DEPS_COMMAND: quotedCommand },
    { readRemoteUrl: () => null },
  );
  const plan = buildSubstitutionPlan(scanPlaceholderTokens(root), resolution);
  applySubstitutionPlan(root, plan);
  // The JSON site parses and round-trips the raw command...
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as { commands: Record<string, string> };
  assert.equal(config.commands['install-deps'], quotedCommand);
  // ...while the markdown site receives it unescaped.
  assert.equal(
    readFileSync(join(root, 'INSTALL.md'), 'utf8'),
    `| **install-deps** | \`${quotedCommand}\` |\n`,
  );
});

// ---------------------------------------------------------------------------
// Scan / plan / apply
// ---------------------------------------------------------------------------

test('substitution applies exactly the planned edits and keeps config.json valid', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const resolution = resolvePlaceholderValues(
    root,
    { ...ALL_OVERRIDES },
    {
      readRemoteUrl: () => null,
    },
  );
  const plan = buildSubstitutionPlan(scanPlaceholderTokens(root), resolution);
  assert.deepEqual(plan.residue, []);
  const docsIndex = plan.entries.filter(
    (entry) => entry.file === 'docs/index.md',
  );
  assert.deepEqual(docsIndex, [
    {
      file: 'docs/index.md',
      placeholder: 'REPO_NAME',
      occurrences: 2,
      from: '{{REPO_NAME}}',
      to: 'my-app',
    },
  ]);

  const filesChanged = applySubstitutionPlan(root, plan);
  assert.equal(filesChanged, 2);
  assert.equal(
    readFileSync(join(root, 'docs', 'index.md'), 'utf8'),
    '# my-app\n\nWorktree example: ../my-app.issue-1-fix\n',
  );
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as {
    markerPrefix: string;
    trustedMarkerActors: string[];
    commands: Record<string, string>;
  };
  assert.equal(config.markerPrefix, 'my-app');
  assert.deepEqual(config.trustedMarkerActors, ['trusted-user-a']);
  assert.equal(config.commands['install-deps'], 'npm install');
  // The replacement pass converged: no {{...}} strings remain.
  assert.deepEqual(scanPlaceholderTokens(root), []);
});

test('unresolved placeholders block as residue; unknown tokens stay informational', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  writeFileSync(join(root, 'NOTES.md'), 'Leftover {{UNKNOWN_TOKEN}} here\n');
  const { REPO_NAME: _omitted, ...withoutRepoName } = ALL_OVERRIDES;
  const resolution = resolvePlaceholderValues(root, withoutRepoName, {
    readRemoteUrl: () => null,
  });
  const plan = buildSubstitutionPlan(scanPlaceholderTokens(root), resolution);
  assert.deepEqual(
    plan.residue.map((entry) => [entry.file, entry.token]),
    [['docs/index.md', '{{REPO_NAME}}']],
  );
  // An adopter's own {{UPPER_SNAKE}} template token must not make the
  // run permanently non-convergent — wave 1 cannot know the copied set.
  assert.deepEqual(
    plan.unknownTokens.map((entry) => [entry.file, entry.token]),
    [['NOTES.md', '{{UNKNOWN_TOKEN}}']],
  );
});

test('a substitution value containing another token is never re-substituted', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const resolution = resolvePlaceholderValues(
    root,
    {
      ...ALL_OVERRIDES,
      FIX_VALIDATE_COMMANDS: 'echo {{PRE_PUSH_VALIDATE_COMMANDS}}',
    },
    { readRemoteUrl: () => null },
  );
  const plan = buildSubstitutionPlan(scanPlaceholderTokens(root), resolution);
  applySubstitutionPlan(root, plan);
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as { commands: Record<string, string> };
  // Single-pass replacement keeps the operator's literal flag value.
  assert.equal(
    config.commands['fix-validate'],
    'echo {{PRE_PUSH_VALIDATE_COMMANDS}}',
  );
  assert.equal(
    config.commands['pre-push-validate'],
    'npm run lint && npm run test',
  );
});

test('binary files and excluded directories are not scanned', () => {
  const root = makeFixtureDir();
  writeFileSync(join(root, 'blob.bin'), Buffer.from('{{REPO_NAME}}\0tail'));
  mkdirSync(join(root, 'node_modules', 'pkg'), { recursive: true });
  writeFileSync(join(root, 'node_modules', 'pkg', 'x.md'), '{{REPO_NAME}}');
  mkdirSync(join(root, '.git'), { recursive: true });
  writeFileSync(join(root, '.git', 'config'), '{{REPO_NAME}}');
  assert.deepEqual(scanPlaceholderTokens(root), []);
});

// ---------------------------------------------------------------------------
// #1924 — meta-docs that document the placeholders stay literal
// ---------------------------------------------------------------------------

/** Write a token-bearing copy of each `SCAN_EXCLUDED_PATHS` doc into `root`. */
function writeExcludedMetaDocs(root: string): void {
  for (const relativePath of SCAN_EXCLUDED_PATHS) {
    const absolute = join(root, ...relativePath.split('/'));
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(
      absolute,
      `# Reference\n\n\`{{REPO_NAME}}\` names the repository.\n`,
    );
  }
}

test('scanPlaceholderTokens skips SCAN_EXCLUDED_PATHS meta-docs entirely', () => {
  const root = makeFixtureDir();
  writeExcludedMetaDocs(root);
  writeFileSync(join(root, 'README.md'), '# {{REPO_NAME}}\n');
  const scans = scanPlaceholderTokens(root);
  assert.deepEqual(scans.map((scan) => scan.file).sort(), ['README.md']);
});

test('--substitute leaves the meta-docs byte-identical, including on a second re-sync run', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  writeExcludedMetaDocs(root);
  const before = new Map(
    [...SCAN_EXCLUDED_PATHS].map((relativePath) => [
      relativePath,
      readFileSync(join(root, ...relativePath.split('/'))),
    ]),
  );
  const resolution = resolvePlaceholderValues(root, ALL_OVERRIDES, {
    readRemoteUrl: () => null,
  });
  for (let run = 0; run < 2; run += 1) {
    const plan = buildSubstitutionPlan(scanPlaceholderTokens(root), resolution);
    // The meta-docs never contribute a plan entry.
    assert.ok(
      plan.entries.every((entry) => !SCAN_EXCLUDED_PATHS.has(entry.file)),
    );
    applySubstitutionPlan(root, plan);
  }
  for (const [relativePath, original] of before) {
    const after = readFileSync(join(root, ...relativePath.split('/')));
    assert.ok(original.equals(after), `byte mismatch: ${relativePath}`);
  }
  // Every non-excluded site still converges normally in the same run.
  assert.equal(
    readFileSync(join(root, 'docs', 'index.md'), 'utf8'),
    '# my-app\n\nWorktree example: ../my-app.issue-1-fix\n',
  );
});

test('applySubstitutionPlan refuses to rewrite a SCAN_EXCLUDED_PATHS entry even from a hand-built plan', () => {
  const root = makeFixtureDir();
  writeExcludedMetaDocs(root);
  const [excludedPath] = SCAN_EXCLUDED_PATHS;
  const before = readFileSync(join(root, ...excludedPath.split('/')));
  const filesChanged = applySubstitutionPlan(root, {
    entries: [
      {
        file: excludedPath,
        placeholder: 'REPO_NAME',
        occurrences: 1,
        from: '{{REPO_NAME}}',
        to: 'my-app',
      },
    ],
    residue: [],
    unknownTokens: [],
  });
  assert.equal(filesChanged, 0);
  assert.ok(
    before.equals(readFileSync(join(root, ...excludedPath.split('/')))),
  );
});

test('checkPlaceholderResidue does not report the meta-docs as unresolved residue', () => {
  const root = makeFixtureDir();
  writeExcludedMetaDocs(root);
  const result = checkPlaceholderResidue(root, CORE_SCAN_SCOPE);
  assert.deepEqual(result.residue, []);
  assert.deepEqual(result.unknownTokens, []);
  assert.deepEqual(result.outOfScopeTokens, []);
});

test('listSkippedPlaceholderPaths reports only the meta-docs present in the target, sorted', () => {
  const root = makeFixtureDir();
  const [firstPath] = [...SCAN_EXCLUDED_PATHS].sort();
  mkdirSync(dirname(join(root, ...firstPath.split('/'))), {
    recursive: true,
  });
  writeFileSync(join(root, ...firstPath.split('/')), '# ref\n');
  assert.deepEqual(listSkippedPlaceholderPaths(root), [firstPath]);
});

// ---------------------------------------------------------------------------
// resolvePlaceholderScanScope / partitionScansByScope (#3291)
// ---------------------------------------------------------------------------

test('resolvePlaceholderScanScope includes every manifest target path not in SCAN_EXCLUDED_PATHS', () => {
  const [excludedPath] = SCAN_EXCLUDED_PATHS;
  const scope = resolvePlaceholderScanScope([
    { sourcePath: `idd-template/${excludedPath}`, targetPath: excludedPath },
    { sourcePath: 'idd-template/README.md', targetPath: 'README.md' },
  ]);
  assert.equal(scope.has(excludedPath), false);
  assert.equal(scope.has('README.md'), true);
  assert.equal(scope.size, 1);
});

test('resolvePlaceholderScanScope returns an empty scope for an empty file list', () => {
  assert.equal(resolvePlaceholderScanScope([]).size, 0);
});

test('partitionScansByScope keeps an in-scope scan unchanged and reports nothing out of scope', () => {
  const scans = [
    { file: 'README.md', tokens: new Map([['{{REPO_NAME}}', 1]]) },
  ];
  const { inScope, outOfScopeTokens } = partitionScansByScope(
    scans,
    new Set(['README.md']),
  );
  assert.deepEqual(inScope, scans);
  assert.deepEqual(outOfScopeTokens, []);
});

test('partitionScansByScope flattens an out-of-scope scan into outOfScopeTokens, known or unknown token alike', () => {
  const scans = [
    {
      file: 'LEFTOVER.md',
      tokens: new Map([
        ['{{REPO_NAME}}', 1],
        ['{{SOME_ADOPTER_TOKEN}}', 2],
      ]),
    },
  ];
  const { inScope, outOfScopeTokens } = partitionScansByScope(
    scans,
    new Set(['README.md']),
  );
  assert.deepEqual(inScope, []);
  assert.deepEqual(
    outOfScopeTokens.sort((a, b) => a.token.localeCompare(b.token)),
    [
      { file: 'LEFTOVER.md', token: '{{REPO_NAME}}', occurrences: 1 },
      { file: 'LEFTOVER.md', token: '{{SOME_ADOPTER_TOKEN}}', occurrences: 2 },
    ],
  );
});

test('partitionScansByScope handles a mix of in-scope and out-of-scope scans in one call', () => {
  const scans = [
    { file: 'README.md', tokens: new Map([['{{REPO_NAME}}', 1]]) },
    { file: 'LEFTOVER.md', tokens: new Map([['{{REPO_NAME}}', 1]]) },
  ];
  const { inScope, outOfScopeTokens } = partitionScansByScope(
    scans,
    new Set(['README.md']),
  );
  assert.deepEqual(
    inScope.map((scan) => scan.file),
    ['README.md'],
  );
  assert.deepEqual(
    outOfScopeTokens.map((entry) => entry.file),
    ['LEFTOVER.md'],
  );
});

// ---------------------------------------------------------------------------
// Wave 2: --import (manifest-driven fetch/copy)
// ---------------------------------------------------------------------------

const CORE_FILES_BLOCK_MARKER =
  '<!-- audit:generated id=idd-template-core-files -->';

test('resolveCoreTemplateFiles matches the ONBOARDING.md idd-template-core-files generated block', () => {
  const onboardingPath = join(REPO_ROOT, 'idd-template', 'ONBOARDING.md');
  const text = readFileSync(onboardingPath, 'utf8');
  const markerIndex = text.indexOf(CORE_FILES_BLOCK_MARKER);
  assert.ok(markerIndex !== -1, 'core-files generated block marker not found');
  const fenceStart = text.indexOf('```text\n', markerIndex);
  assert.ok(fenceStart !== -1, 'core-files code fence not found');
  const contentStart = fenceStart + '```text\n'.length;
  const fenceEnd = text.indexOf('\n```', contentStart);
  assert.ok(fenceEnd !== -1, 'core-files code fence not closed');
  const documented = text
    .slice(contentStart, fenceEnd)
    .split('\n')
    .filter((line) => line.length > 0);

  const resolved = resolveCoreTemplateFiles(REPO_ROOT).map(
    (file) => file.targetPath,
  );
  assert.deepEqual(
    resolved,
    documented,
    "audit/sync-manifest.json's idd-template-core-files paths must match the rendered ONBOARDING.md block exactly",
  );
});

test('resolveCoreTemplateFiles includes post-merge-cleanup.yml in the core (auto-imported) file set (idd-skill#1832)', () => {
  const resolved = resolveCoreTemplateFiles(REPO_ROOT);
  const workflowFile = resolved.find(
    (file) => file.targetPath === '.github/workflows/post-merge-cleanup.yml',
  );
  assert.ok(
    workflowFile,
    'expected .github/workflows/post-merge-cleanup.yml in the core template file set, so a fresh `idd-onboard.mjs --import` copies it without a separate opt-in step',
  );
  assert.equal(
    workflowFile?.sourcePath,
    'idd-template/.github/workflows/post-merge-cleanup.yml',
  );

  // resolveImportFiles vends the same core set for every profile
  // (including no profile at all) -- unlike the vendored-node-only
  // helper bundle, this file is not profile-conditional.
  for (const profile of [undefined, ...PROFILE_NAMES]) {
    const files = resolveImportFiles(REPO_ROOT, profile).files;
    assert.ok(
      files.some(
        (file) =>
          file.targetPath === '.github/workflows/post-merge-cleanup.yml',
      ),
      `expected post-merge-cleanup.yml in resolveImportFiles output for profile ${String(profile)}`,
    );
  }
});

test('resolveImportFiles never manages root agent entry files for any profile', () => {
  for (const profile of [undefined, ...PROFILE_NAMES]) {
    const files = resolveImportFiles(REPO_ROOT, profile).files;
    for (const entryPath of ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']) {
      assert.ok(
        !files.some((file) => file.targetPath === entryPath),
        `profile ${String(profile)} must leave root ${entryPath} repository-owned`,
      );
    }
  }
});

test('resolveCoreTemplateFiles rejects a source tree without a readable manifest', () => {
  assert.throws(
    () => resolveCoreTemplateFiles(makeFixtureDir()),
    /audit\/sync-manifest\.json/u,
  );
});

/** Write a minimal sync-manifest.json declaring exactly the given paths. */
function writeCoreFilesManifest(
  root: string,
  paths: string[],
  stripPrefix = 'idd-template/',
): void {
  mkdirSync(join(root, 'audit'), { recursive: true });
  writeFileSync(
    join(root, 'audit', 'sync-manifest.json'),
    JSON.stringify({
      generatedBlocks: [
        {
          id: 'idd-template-core-files',
          file: 'idd-template/ONBOARDING.md',
          stripPrefix,
          paths,
        },
      ],
    }),
  );
}

test('resolveCoreTemplateFiles rejects a manifest path that parent-traverses out of the source root', () => {
  const root = makeFixtureDir();
  writeCoreFilesManifest(root, ['idd-template/../../../etc/passwd']);
  assert.throws(() => resolveCoreTemplateFiles(root), /unsafe manifest path/u);
});

test('resolveCoreTemplateFiles rejects an absolute manifest path', () => {
  const root = makeFixtureDir();
  writeCoreFilesManifest(root, ['/etc/passwd'], '');
  assert.throws(() => resolveCoreTemplateFiles(root), /unsafe manifest path/u);
});

/** Write an arbitrary (possibly malformed) sync-manifest.json body. */
function writeRawManifest(root: string, body: unknown): void {
  mkdirSync(join(root, 'audit'), { recursive: true });
  writeFileSync(
    join(root, 'audit', 'sync-manifest.json'),
    JSON.stringify(body),
  );
}

test('resolveCoreTemplateFiles rejects a malformed generatedBlocks instead of throwing a raw TypeError', () => {
  const root = makeFixtureDir();
  writeRawManifest(root, { generatedBlocks: 'not-an-array' });
  assert.throws(
    () => resolveCoreTemplateFiles(root),
    /malformed generatedBlocks/u,
  );
});

test('resolveCoreTemplateFiles rejects a non-array paths field instead of throwing a raw TypeError', () => {
  const root = makeFixtureDir();
  writeRawManifest(root, {
    generatedBlocks: [{ id: 'idd-template-core-files', paths: 'not-an-array' }],
  });
  assert.throws(
    () => resolveCoreTemplateFiles(root),
    /valid paths: string\[\]/u,
  );
});

test('resolveCoreTemplateFiles rejects a paths array containing a non-string entry', () => {
  const root = makeFixtureDir();
  writeRawManifest(root, {
    generatedBlocks: [
      { id: 'idd-template-core-files', paths: ['idd-template/a.md', 42] },
    ],
  });
  assert.throws(
    () => resolveCoreTemplateFiles(root),
    /valid paths: string\[\]/u,
  );
});

test('resolveCoreTemplateFiles rejects a non-string stripPrefix', () => {
  const root = makeFixtureDir();
  writeRawManifest(root, {
    generatedBlocks: [
      {
        id: 'idd-template-core-files',
        paths: ['idd-template/a.md'],
        stripPrefix: 42,
      },
    ],
  });
  assert.throws(
    () => resolveCoreTemplateFiles(root),
    /valid paths: string\[\]/u,
  );
});

test('resolveImportFiles vends no extra files for a non-vendored-node profile', () => {
  const withoutProfile = resolveImportFiles(REPO_ROOT);
  const packageManagerProfile = resolveImportFiles(
    REPO_ROOT,
    'package-manager',
  );
  const coreTargets = resolveCoreTemplateFiles(REPO_ROOT).map(
    (f) => f.targetPath,
  );
  assert.deepEqual(
    withoutProfile.files.map((f) => f.targetPath),
    coreTargets,
  );
  assert.deepEqual(withoutProfile.missingSource, []);
  assert.deepEqual(
    packageManagerProfile.files.map((f) => f.targetPath),
    coreTargets,
  );
  assert.deepEqual(packageManagerProfile.missingSource, []);
});

test('resolveImportFiles includes the helper bundle only for the vendored-node profile', () => {
  const resolved = resolveImportFiles(REPO_ROOT, 'vendored-node');
  assert.deepEqual(resolved.missingSource, []);
  const coreTargets = new Set(
    resolveCoreTemplateFiles(REPO_ROOT).map((f) => f.targetPath),
  );
  const helperTargets = new Set(
    collectVendoredFiles(REPO_ROOT).map((f) => f.targetPath),
  );
  const resultTargets = new Set(resolved.files.map((f) => f.targetPath));
  assert.equal(resultTargets.size, coreTargets.size + helperTargets.size);
  for (const target of coreTargets) {
    assert.ok(resultTargets.has(target), `missing core file: ${target}`);
  }
  for (const target of helperTargets) {
    assert.ok(resultTargets.has(target), `missing helper file: ${target}`);
  }
});

test('resolveImportFiles rejects an unknown --profile value', () => {
  assert.throws(
    () => resolveImportFiles(REPO_ROOT, 'bogus-profile'),
    /unknown --profile/u,
  );
});

/**
 * A real idd-skill tree copy with one vendored helper entry deleted, so
 * collectVendoredFiles's import-graph walk hits that missing file.
 * Excludes node_modules and other heavy/irrelevant directories to keep
 * the copy cheap.
 */
function makeIncompleteVendoredSourceFixture(
  missingRelativePath: string,
): string {
  const root = makeFixtureDir();
  for (const dir of [
    'idd-template',
    'audit',
    'scripts',
    'schemas',
    'fixtures',
  ]) {
    const source = join(REPO_ROOT, dir);
    if (existsSync(source)) {
      cpSync(source, join(root, dir), { recursive: true });
    }
  }
  rmSync(join(root, missingRelativePath), { force: true });
  return root;
}

test('resolveImportFiles reports a missing vendored helper file via missingSource instead of crashing', () => {
  const sourceRoot = makeIncompleteVendoredSourceFixture(
    'scripts/branch-name.mjs',
  );
  const resolved = resolveImportFiles(sourceRoot, 'vendored-node');
  assert.deepEqual(resolved.missingSource, ['scripts/branch-name.mjs']);
  // The core file set still resolves even though the vendored bundle
  // walk was interrupted by the missing helper file.
  assert.ok(resolved.files.length > 0);
  assert.ok(
    resolved.files.every(
      (file) => file.targetPath !== 'scripts/branch-name.mjs',
    ),
  );
});

test('checkHeldSchemaDrift rejects path traversal in a degraded held script path', () => {
  const sourceRoot = makeIncompleteVendoredSourceFixture(
    'scripts/branch-name.mjs',
  );
  const targetRoot = makeFixtureDir();
  const externalRoot = makeFixtureDir();
  const externalModule = join(externalRoot, 'other.mjs');
  writeFileSync(externalModule, "globSync('schemas/*.json');\n");
  mkdirSync(join(targetRoot, 'schemas'), { recursive: true });
  writeFileSync(
    join(sourceRoot, 'schemas', 'policy.schema.json'),
    '{ "version": 2 }\n',
  );
  writeFileSync(
    join(targetRoot, 'schemas', 'policy.schema.json'),
    '{ "version": 1 }\n',
  );
  const externalRelativePath = relative('/', externalModule).replaceAll(
    '\\',
    '/',
  );
  const heldPath = `scripts/../../../${externalRelativePath}`;
  assert.deepEqual(
    checkHeldSchemaDrift(sourceRoot, targetRoot, {
      profile: 'vendored-node',
      hold: [heldPath],
    }).findings,
    [],
  );
});

test('buildImportPlan --hold excludes the named entry, classifying it "held", while every other entry still imports', () => {
  const sourceRoot = makeImportSourceFixture({
    'a.md': 'alpha\n',
    'b.md': 'bravo\n',
    'c.md': 'charlie\n',
  });
  const targetRoot = makeFixtureDir();

  const plan = buildImportPlan(sourceRoot, targetRoot, { hold: ['b.md'] });
  const byTarget = new Map(plan.entries.map((e) => [e.targetPath, e]));
  assert.equal(byTarget.get('a.md')?.classification, 'new');
  assert.equal(byTarget.get('b.md')?.classification, 'held');
  assert.equal(byTarget.get('c.md')?.classification, 'new');
  assert.deepEqual(plan.heldTargets, ['b.md']);
  // Never blocking.
  assert.deepEqual(plan.missingSource, []);
  assert.deepEqual(plan.blockedOverwrites, []);
  assert.deepEqual(plan.nonFileTargetCollisions, []);

  const filesChanged = applyImportPlan(sourceRoot, targetRoot, plan);
  assert.equal(filesChanged, 2);
  assert.ok(existsSync(join(targetRoot, 'a.md')));
  assert.ok(existsSync(join(targetRoot, 'c.md')));
  assert.ok(!existsSync(join(targetRoot, 'b.md')));
});

test('buildImportPlan throws a clear error when --hold names a path outside the resolved manifest', () => {
  const sourceRoot = makeImportSourceFixture({ 'a.md': 'alpha\n' });
  assert.throws(
    () =>
      buildImportPlan(sourceRoot, makeFixtureDir(), {
        hold: ['does-not-exist.md'],
      }),
    /unknown --hold/u,
  );
});

test('buildImportPlan refuses --hold on .github/idd/config.json, failing closed (#3959)', () => {
  assert.throws(
    () =>
      buildImportPlan(REPO_ROOT, makeFixtureDir(), {
        hold: ['.github/idd/config.json'],
      }),
    /refusing --hold \.github\/idd\/config\.json/u,
  );
});

test('buildImportPlan imports .github/idd/config.json with all four commands keys when --hold is omitted (#3959)', () => {
  const targetRoot = makeFixtureDir();
  const plan = buildImportPlan(REPO_ROOT, targetRoot);
  const config = plan.entries.find(
    (entry) => entry.targetPath === '.github/idd/config.json',
  );
  assert.ok(config, 'config.json is part of the resolved manifest');
  assert.notEqual(config.classification, 'held');

  applyImportPlan(REPO_ROOT, targetRoot, plan);
  const written = JSON.parse(
    readFileSync(join(targetRoot, '.github', 'idd', 'config.json'), 'utf8'),
  );
  assert.deepEqual(Object.keys(written.commands).sort(), [
    'fix-validate',
    'install-deps',
    'post-fix-validate',
    'pre-push-validate',
  ]);
});

test('buildImportPlan never classifies an entry "held" when --hold is omitted (default-behavior regression)', () => {
  const targetRoot = makeFixtureDir();
  const plan = buildImportPlan(REPO_ROOT, targetRoot);
  assert.deepEqual(plan.heldTargets, []);
  assert.ok(plan.entries.every((entry) => entry.classification !== 'held'));
});

test('buildImportPlan skips the unknown --hold check when vendored-node resolution degrades (missingSource non-empty)', () => {
  // A --hold value naming the same missing vendored helper file must not
  // surface as a misleading "unknown --hold" usage error (exit 2) -- the
  // degraded resolveImportFiles view can't tell whether that path would
  // have been in the true manifest, so the real problem (missingSource)
  // must stay the visible signal instead.
  const sourceRoot = makeIncompleteVendoredSourceFixture(
    'scripts/branch-name.mjs',
  );
  const targetRoot = makeFixtureDir();
  const plan = buildImportPlan(sourceRoot, targetRoot, {
    profile: 'vendored-node',
    hold: ['scripts/branch-name.mjs'],
  });
  assert.deepEqual(plan.missingSource, ['scripts/branch-name.mjs']);
  assert.deepEqual(plan.heldTargets, []);
  assert.ok(plan.entries.every((entry) => entry.classification !== 'held'));
});

test('buildImportPlan holds a genuine vendored-node helper file (non-degraded resolution)', () => {
  const targetRoot = makeFixtureDir();
  const plan = buildImportPlan(REPO_ROOT, targetRoot, {
    profile: 'vendored-node',
    hold: ['scripts/branch-name.mjs'],
  });
  assert.deepEqual(plan.missingSource, []);
  assert.deepEqual(plan.heldTargets, ['scripts/branch-name.mjs']);
  const held = plan.entries.find(
    (entry) => entry.targetPath === 'scripts/branch-name.mjs',
  );
  assert.equal(held?.classification, 'held');
  // Every other vendored-node helper file, and the core file set, still
  // import normally.
  assert.ok(
    plan.entries.some(
      (entry) =>
        entry.targetPath !== 'scripts/branch-name.mjs' &&
        entry.classification === 'new',
    ),
  );
  const filesChanged = applyImportPlan(REPO_ROOT, targetRoot, plan);
  assert.equal(filesChanged, plan.entries.length - 1);
  assert.ok(!existsSync(join(targetRoot, 'scripts', 'branch-name.mjs')));
});

test('buildImportPlan reports heldTargets in manifest-resolution order, not argv order', () => {
  const sourceRoot = makeImportSourceFixture({
    'a.md': 'alpha\n',
    'b.md': 'bravo\n',
    'c.md': 'charlie\n',
  });
  const targetRoot = makeFixtureDir();
  // argv/--hold order is deliberately reversed from manifest order.
  const plan = buildImportPlan(sourceRoot, targetRoot, {
    hold: ['c.md', 'a.md'],
  });
  assert.deepEqual(plan.heldTargets, ['a.md', 'c.md']);
});

test('buildImportPlan blocks a non-directory ancestor collision, not just a leaf collision', () => {
  const sourceRoot = makeImportSourceFixture({ 'nested/a.md': 'alpha\n' });
  const targetRoot = makeFixtureDir();
  // A plain file occupies "nested", the ancestor directory the manifest
  // path "nested/a.md" needs to be created under.
  writeFileSync(join(targetRoot, 'nested'), 'not a directory\n');

  const plan = buildImportPlan(sourceRoot, targetRoot);
  assert.equal(plan.entries[0]?.classification, 'blocked-non-file');
  assert.deepEqual(plan.nonFileTargetCollisions, ['nested/a.md']);

  // applyImportPlan must never attempt the impossible mkdirSync/copy, even
  // if a caller applied the plan without checking the blocking arrays.
  assert.equal(applyImportPlan(sourceRoot, targetRoot, plan), 0);
  assert.ok(statSync(join(targetRoot, 'nested')).isFile());
});

test('buildImportPlan blocks a symlink at the leaf target path instead of following it', () => {
  const sourceRoot = makeImportSourceFixture({ 'a.md': 'alpha\n' });
  const targetRoot = makeFixtureDir();
  const linkTarget = join(targetRoot, 'real.md');
  writeFileSync(linkTarget, 'alpha\n');
  symlinkSync(linkTarget, join(targetRoot, 'a.md'));

  const plan = buildImportPlan(sourceRoot, targetRoot);
  const entry = plan.entries.find((e) => e.targetPath === 'a.md');
  assert.equal(entry?.classification, 'blocked-non-file');
  assert.deepEqual(plan.nonFileTargetCollisions, ['a.md']);

  // Even with --force, applyImportPlan must never write through the
  // symlink (force overrides a differing *file*, not a type collision).
  const forcedPlan = buildImportPlan(sourceRoot, targetRoot, { force: true });
  assert.equal(applyImportPlan(sourceRoot, targetRoot, forcedPlan), 0);
  assert.ok(lstatSync(join(targetRoot, 'a.md')).isSymbolicLink());
});

test('buildImportPlan blocks a symlinked ancestor directory in the target tree', () => {
  const sourceRoot = makeImportSourceFixture({ 'nested/a.md': 'alpha\n' });
  const targetRoot = makeFixtureDir();
  const realDir = join(targetRoot, 'real-dir');
  mkdirSync(realDir, { recursive: true });
  symlinkSync(realDir, join(targetRoot, 'nested'));

  const plan = buildImportPlan(sourceRoot, targetRoot);
  assert.equal(plan.entries[0]?.classification, 'blocked-non-file');
  assert.deepEqual(plan.nonFileTargetCollisions, ['nested/a.md']);
  assert.equal(applyImportPlan(sourceRoot, targetRoot, plan), 0);
  // The symlink itself must survive untouched — no write escaped through
  // it into realDir.
  assert.ok(lstatSync(join(targetRoot, 'nested')).isSymbolicLink());
  assert.deepEqual(readdirSync(realDir), []);
});

test('buildImportPlan blocks a symlinked ancestor even when the leaf already exists under it', () => {
  // The more dangerous variant of the previous test: fileExists() on the
  // joined target path would report "exists" here (the leaf resolves,
  // through the symlinked ancestor, to a real file), so the ancestor
  // check must run unconditionally rather than only when the leaf is
  // absent -- otherwise this case would fall through to unchanged /
  // overwrite and applyImportPlan would read or write straight through
  // the symlinked ancestor.
  const sourceRoot = makeImportSourceFixture({ 'nested/a.md': 'alpha\n' });
  const targetRoot = makeFixtureDir();
  const realDir = join(targetRoot, 'real-dir');
  mkdirSync(realDir, { recursive: true });
  writeFileSync(join(realDir, 'a.md'), 'alpha\n'); // byte-identical to source
  symlinkSync(realDir, join(targetRoot, 'nested'));

  const plan = buildImportPlan(sourceRoot, targetRoot);
  assert.equal(plan.entries[0]?.classification, 'blocked-non-file');
  assert.deepEqual(plan.nonFileTargetCollisions, ['nested/a.md']);

  // Even with --force (which only overrides a differing *file*), the
  // symlinked ancestor must still block.
  const forcedPlan = buildImportPlan(sourceRoot, targetRoot, { force: true });
  assert.equal(forcedPlan.entries[0]?.classification, 'blocked-non-file');
  assert.equal(applyImportPlan(sourceRoot, targetRoot, forcedPlan), 0);
  assert.ok(lstatSync(join(targetRoot, 'nested')).isSymbolicLink());
});

test('buildImportPlan reports a symlinked source file as missing rather than reading through it', () => {
  const sourceRoot = makeFixtureDir();
  writeCoreFilesManifest(sourceRoot, ['idd-template/a.md']);
  mkdirSync(join(sourceRoot, 'idd-template'), { recursive: true });
  const realFile = join(sourceRoot, 'real.md');
  writeFileSync(realFile, 'alpha\n');
  symlinkSync(realFile, join(sourceRoot, 'idd-template', 'a.md'));

  const plan = buildImportPlan(sourceRoot, makeFixtureDir());
  assert.deepEqual(plan.missingSource, ['idd-template/a.md']);
  assert.equal(plan.entries.length, 0);
});

/** A minimal idd-skill-shaped source tree: just enough for resolveImportFiles. */
function makeImportSourceFixture(files: Record<string, string>): string {
  const root = makeFixtureDir();
  const paths = Object.keys(files).map((rel) => `idd-template/${rel}`);
  mkdirSync(join(root, 'audit'), { recursive: true });
  writeFileSync(
    join(root, 'audit', 'sync-manifest.json'),
    JSON.stringify(
      {
        generatedBlocks: [
          {
            id: 'idd-template-core-files',
            file: 'idd-template/ONBOARDING.md',
            stripPrefix: 'idd-template/',
            paths,
          },
        ],
      },
      null,
      2,
    ),
  );
  for (const [rel, content] of Object.entries(files)) {
    const absolute = join(root, 'idd-template', rel);
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
  return root;
}

test('buildImportPlan classifies new, unchanged, and blocked-overwrite target files', () => {
  const sourceRoot = makeImportSourceFixture({
    'a.md': 'alpha\n',
    'b.md': 'bravo\n',
    'c.md': 'charlie\n',
  });
  const targetRoot = makeFixtureDir();
  writeFileSync(join(targetRoot, 'a.md'), 'alpha\n'); // byte-identical
  writeFileSync(join(targetRoot, 'b.md'), 'DIFFERENT\n'); // differs
  // c.md is absent from the target -> new

  const plan = buildImportPlan(sourceRoot, targetRoot);
  const byTarget = new Map(plan.entries.map((e) => [e.targetPath, e]));
  assert.equal(byTarget.get('a.md')?.classification, 'unchanged');
  assert.equal(byTarget.get('b.md')?.classification, 'overwrite');
  assert.equal(byTarget.get('c.md')?.classification, 'new');
  assert.deepEqual(plan.blockedOverwrites, ['b.md']);
  assert.deepEqual(plan.missingSource, []);
});

test('buildImportPlan reports missing declared source files and plans nothing for them', () => {
  const sourceRoot = makeImportSourceFixture({ 'a.md': 'alpha\n' });
  // Simulate a stale/shallow --source checkout missing a declared file.
  rmSync(join(sourceRoot, 'idd-template', 'a.md'));
  const plan = buildImportPlan(sourceRoot, makeFixtureDir());
  assert.deepEqual(plan.missingSource, ['idd-template/a.md']);
  assert.equal(plan.entries.length, 0);
});

test('buildImportPlan blocks a non-file target collision even with --force, and applyImportPlan never attempts it', () => {
  const sourceRoot = makeImportSourceFixture({ 'a.md': 'alpha\n' });
  const targetRoot = makeFixtureDir();
  // A directory already occupies the declared target path.
  mkdirSync(join(targetRoot, 'a.md'), { recursive: true });

  const plan = buildImportPlan(sourceRoot, targetRoot);
  assert.equal(plan.entries[0]?.classification, 'blocked-non-file');
  assert.deepEqual(plan.nonFileTargetCollisions, ['a.md']);
  assert.deepEqual(plan.blockedOverwrites, []);

  // --force overrides a differing *file*, but must not paper over a
  // fundamental type collision it cannot copyFileSync onto.
  const forcedPlan = buildImportPlan(sourceRoot, targetRoot, { force: true });
  assert.equal(forcedPlan.entries[0]?.classification, 'blocked-non-file');
  assert.deepEqual(forcedPlan.nonFileTargetCollisions, ['a.md']);

  // Even if a caller applied the plan without gating on the blocking
  // finding, applyImportPlan itself must never attempt the impossible
  // copy (which would throw EISDIR/ENOTDIR).
  assert.equal(applyImportPlan(sourceRoot, targetRoot, forcedPlan), 0);
  assert.ok(statSync(join(targetRoot, 'a.md')).isDirectory());
});

test('applyImportPlan copies new nested files byte-identically and preserves the source mode bit', () => {
  const sourceRoot = makeImportSourceFixture({
    'hooks/pre-commit': '#!/bin/sh\necho hook\n',
  });
  chmodSync(join(sourceRoot, 'idd-template', 'hooks', 'pre-commit'), 0o755);
  const targetRoot = makeFixtureDir();
  const plan = buildImportPlan(sourceRoot, targetRoot);
  assert.equal(plan.entries[0]?.classification, 'new');
  const filesChanged = applyImportPlan(sourceRoot, targetRoot, plan);
  assert.equal(filesChanged, 1);
  const targetHook = join(targetRoot, 'hooks', 'pre-commit');
  assert.equal(readFileSync(targetHook, 'utf8'), '#!/bin/sh\necho hook\n');
  // `chmodSync` on native Windows cannot set the granular POSIX mode this
  // fixture requests (`0o755`): it only toggles the read-only attribute, so
  // a "writable" request always collapses to `0o666` regardless of which
  // specific bits were asked for (see the root-cause note on the
  // `.githooks/pre-commit` copy test below, issue #2577). `applyImportPlan`
  // still preserves whatever `statSync(source).mode` actually is -- which
  // is the only thing this test can verify on this platform.
  const expectedMode =
    process.platform === 'win32'
      ? statSync(join(sourceRoot, 'idd-template', 'hooks', 'pre-commit')).mode &
        0o777
      : 0o755;
  assert.equal(statSync(targetHook).mode & 0o777, expectedMode);
});

test('applyImportPlan skips unchanged files without rewriting them', () => {
  const sourceRoot = makeImportSourceFixture({ 'a.md': 'same\n' });
  const targetRoot = makeFixtureDir();
  writeFileSync(join(targetRoot, 'a.md'), 'same\n');
  const plan = buildImportPlan(sourceRoot, targetRoot);
  assert.equal(plan.entries[0]?.classification, 'unchanged');
  assert.equal(applyImportPlan(sourceRoot, targetRoot, plan), 0);
});

test('applyImportPlan only overwrites a differing target when the plan was built with force', () => {
  const sourceRoot = makeImportSourceFixture({ 'a.md': 'new content\n' });
  const targetRoot = makeFixtureDir();
  writeFileSync(join(targetRoot, 'a.md'), 'old content\n');

  const forcedPlan = buildImportPlan(sourceRoot, targetRoot, { force: true });
  assert.deepEqual(forcedPlan.blockedOverwrites, []);
  assert.equal(forcedPlan.entries[0]?.classification, 'overwrite');
  assert.equal(applyImportPlan(sourceRoot, targetRoot, forcedPlan), 1);
  assert.equal(readFileSync(join(targetRoot, 'a.md'), 'utf8'), 'new content\n');
});

test('a real idd-skill source tree imports the full core file set byte-identically into an empty target', () => {
  const targetRoot = makeFixtureDir();
  const plan = buildImportPlan(REPO_ROOT, targetRoot);
  assert.deepEqual(plan.missingSource, []);
  assert.deepEqual(plan.blockedOverwrites, []);
  assert.ok(plan.entries.length > 0);
  assert.ok(plan.entries.every((entry) => entry.classification === 'new'));

  const filesChanged = applyImportPlan(REPO_ROOT, targetRoot, plan);
  assert.equal(filesChanged, plan.entries.length);
  for (const entry of plan.entries) {
    const sourceBytes = readFileSync(join(REPO_ROOT, entry.sourcePath));
    const targetBytes = readFileSync(join(targetRoot, entry.targetPath));
    assert.ok(
      sourceBytes.equals(targetBytes),
      `byte mismatch: ${entry.targetPath}`,
    );
  }
  // The pre-commit hook's executable bit must survive the copy -- but only
  // where the source checkout can carry that bit at all. On native Windows,
  // `fs.statSync().mode` never reports a POSIX execute bit for a git
  // checkout in the first place (NTFS has no such bit, and this repo's
  // common Windows git config `core.fileMode=false` means the index's
  // recorded 100755 mode is never applied on checkout either), so
  // `REPO_ROOT`'s own on-disk `.githooks/pre-commit` already has mode
  // 100666 before `applyImportPlan` ever runs -- there is nothing for
  // `chmodSync(target, statSync(source).mode)` to preserve, and asserting
  // `0o111` here would fail regardless of whether the copy step is correct
  // (issue #2577: this predictable Windows chmod/stat limitation, not a
  // bug in `applyImportPlan`, is what a prior investigation session
  // misdiagnosed as `applyImportPlan` returning 0 -- `0o111` in octal is
  // `73` decimal, matching this fixture's own entry count by coincidence,
  // which pointed the investigation at the wrong assertion).
  const hookMode = statSync(join(targetRoot, '.githooks', 'pre-commit')).mode;
  if (process.platform === 'win32') {
    // Compare against the source's own live execute bits (observed `0` on
    // this platform per the note above) rather than hardcoding `0`: the
    // actual contract under test is "target execute bits match source
    // execute bits", so this still catches a real regression even in an
    // unusual Windows environment that does surface exec bits (Copilot
    // review, PR #2583).
    const sourceMode = statSync(
      join(REPO_ROOT, '.githooks', 'pre-commit'),
    ).mode;
    assert.equal(hookMode & 0o111, sourceMode & 0o111);
    return;
  }
  assert.equal(hookMode & 0o111, 0o111);
});

// ---------------------------------------------------------------------------
// CLI (acceptance criteria) through the committed bin artifact
// ---------------------------------------------------------------------------

const BIN_PATH = join(REPO_ROOT, 'bin', 'idd-onboard.mjs');

function runCliBin(
  args: string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv } = {},
): {
  status: number;
  verdict: Record<string, unknown>;
} {
  try {
    // #2216: every makeFixtureDir() root lives under the OS tmpdir, outside
    // this test process's own cwd (REPO_ROOT) -- widen the confined root so
    // existing fixture-based invocations keep working unchanged. A test
    // exercising the confinement rejection itself spawns the CLI directly,
    // bypassing this helper.
    const stdout = execFileSync(
      process.execPath,
      [BIN_PATH, ...args, '--allow-root', tmpdir()],
      {
        // A test passes `cwd` when the spawned CLI must not read this
        // repository's own config, which enables load control (#3702).
        cwd: options.cwd,
        encoding: 'utf8',
        env: options.env,
      },
    );
    return {
      status: 0,
      verdict: JSON.parse(stdout) as Record<string, unknown>,
    };
  } catch (error) {
    const failed = error as { status?: number; stdout?: string };
    return {
      status: failed.status ?? -1,
      verdict: JSON.parse(String(failed.stdout ?? '{}')) as Record<
        string,
        unknown
      >,
    };
  }
}

const CLI_OVERRIDE_FLAGS = [
  '--repo-name',
  'my-app',
  '--marker-prefix',
  'my-app',
  '--trusted-marker-actor',
  'trusted-user-a',
  '--fix-validate-commands',
  'npm run lint:fix && npm run lint',
  '--pre-push-validate-commands',
  'npm run lint && npm run test',
  '--post-fix-validate-commands',
  'npm run lint:fix && npm run test',
  '--install-deps-command',
  'npm install',
];

test('bin/idd-onboard.mjs --substitute --dry-run prints the plan and writes nothing', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const before = snapshotTree(root);
  const { status, verdict } = runCliBin([
    '--substitute',
    '--dry-run',
    '--target',
    root,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'dry-run');
  assert.equal(verdict.written, false);
  assert.ok(Array.isArray(verdict.plan) && verdict.plan.length > 0);
  assert.deepEqual(verdict.residue, []);
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs --substitute summary lists the skipped meta-doc paths', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  writeExcludedMetaDocs(root);
  const before = new Map(
    [...SCAN_EXCLUDED_PATHS].map((relativePath) => [
      relativePath,
      readFileSync(join(root, ...relativePath.split('/'))),
    ]),
  );
  const { status, verdict } = runCliBin([
    '--substitute',
    '--target',
    root,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(status, 0);
  assert.deepEqual(verdict.skippedPaths, [...SCAN_EXCLUDED_PATHS].sort());
  for (const [relativePath, original] of before) {
    assert.ok(
      original.equals(readFileSync(join(root, ...relativePath.split('/')))),
      `byte mismatch: ${relativePath}`,
    );
  }
});

test('bin/idd-onboard.mjs --substitute writes no guard workflow when untrustedLabelerLogins is unset (#2671)', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const { status, verdict } = runCliBin([
    '--substitute',
    '--target',
    root,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(status, 0);
  assert.deepEqual(verdict.untrustedLabelerGuard, {
    path: UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH,
    logins: [],
    written: false,
  });
  assert.equal(
    existsSync(join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH)),
    false,
  );
});

test('bin/idd-onboard.mjs --substitute generates the guard workflow end-to-end when untrustedLabelerLogins is declared (#2671)', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const configPath = join(root, '.github', 'idd', 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
    string,
    unknown
  >;
  config.labels = { untrustedLabelerLogins: ['triage-bot[bot]'] };
  writeFileSync(configPath, JSON.stringify(config));
  const { status, verdict } = runCliBin([
    '--substitute',
    '--target',
    root,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(status, 0);
  assert.deepEqual(verdict.untrustedLabelerGuard, {
    path: UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH,
    logins: ['triage-bot[bot]'],
    written: true,
  });
  const generated = readFileSync(
    join(root, UNTRUSTED_LABELER_GUARD_WORKFLOW_PATH),
    'utf8',
  );
  assert.match(
    generated,
    /contains\(fromJSON\('\["triage-bot\[bot\]"\]'\), github\.event\.sender\.login\)/,
  );
  // ubuntu-latest for adopter portability, matching
  // docs/customization.md's own recipe -- not this source repository's
  // own ubuntu-slim runner (#2684 review).
  assert.match(generated, /runs-on: ubuntu-latest/);
});

test('bin/idd-onboard.mjs --substitute reports written: true at the top level when only the guard workflow changed (#2684 review)', () => {
  // A caller consuming only the generic top-level `written` field must
  // not conclude "no changes" when filesChanged is 0 but the guard alone
  // was written -- simulate that by re-running --substitute against an
  // already-fully-substituted tree that only just gained a non-empty
  // labels.untrustedLabelerLogins.
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const first = runCliBin([
    '--substitute',
    '--target',
    root,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(first.status, 0);

  const configPath = join(root, '.github', 'idd', 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
    string,
    unknown
  >;
  config.labels = { untrustedLabelerLogins: ['triage-bot[bot]'] };
  writeFileSync(configPath, JSON.stringify(config));

  const second = runCliBin([
    '--substitute',
    '--target',
    root,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(second.status, 0);
  assert.equal(second.verdict.filesChanged, 0);
  assert.equal(
    (second.verdict.untrustedLabelerGuard as { written: boolean }).written,
    true,
  );
  assert.equal(second.verdict.written, true);
});

test('planUntrustedLabelerGuardWorkflow validates the write destination during planning, before any other --substitute write (#2684 review)', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  mkdirSync(join(root, '.github'), { recursive: true });
  symlinkSync(
    trackedMkdtemp('idd-onboard-outside-'),
    join(root, '.github', 'workflows'),
  );
  const configPath = join(root, '.github', 'idd', 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
    string,
    unknown
  >;
  config.labels = { untrustedLabelerLogins: ['bot[bot]'] };
  writeFileSync(configPath, JSON.stringify(config));
  const before = snapshotTree(root);
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--substitute',
        '--target',
        root,
        ...CLI_OVERRIDE_FLAGS,
        '--allow-root',
        tmpdir(),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /non-directory \(e\.g\. a symlink\)/);
  }
  // The whole run aborted before applySubstitutionPlan wrote anything,
  // not only before the guard workflow itself.
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs without --dry-run applies exactly the planned edits', () => {
  const dryRoot = makeFixtureDir();
  writeTemplateFixture(dryRoot);
  const planned = runCliBin([
    '--substitute',
    '--dry-run',
    '--target',
    dryRoot,
    ...CLI_OVERRIDE_FLAGS,
  ]).verdict.plan;

  const applyRoot = makeFixtureDir();
  writeTemplateFixture(applyRoot);
  const { status, verdict } = runCliBin([
    '--substitute',
    '--target',
    applyRoot,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'apply');
  assert.equal(verdict.written, true);
  assert.deepEqual(verdict.plan, planned);
  assert.equal(
    readFileSync(join(applyRoot, 'docs', 'index.md'), 'utf8'),
    '# my-app\n\nWorktree example: ../my-app.issue-1-fix\n',
  );
});

test('bin/idd-onboard.mjs exits 1, reports residue, and writes nothing when unresolved', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const before = snapshotTree(root);
  // Apply mode (no --dry-run): the fail-closed gate must refuse to write
  // a half-substituted tree when any placeholder stays unresolved.
  const { status, verdict } = runCliBin(['--substitute', '--target', root]);
  assert.equal(status, 1);
  assert.equal(verdict.written, false);
  assert.equal(verdict.filesChanged, 0);
  const residue = verdict.residue as { token: string }[];
  assert.ok(residue.length > 0);
  assert.ok(residue.every((entry) => entry.token.startsWith('{{')));
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs exits 2 on usage errors, distinct from residue', () => {
  const root = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [BIN_PATH, '--substitute', '--target', root, '--no-such-flag'],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /unknown argument/);
  }
});

// #3291 review: an isolated copy of the compiled bundle (bin/idd-onboard.mjs
// + its full scripts/*.mjs dependency closure + schemas/, mirroring
// tests/sync-docs.test.mts's own isolated-bundle pattern) with a
// package.json/schemas/ pair present -- so resolveBundleRoot resolves a
// root via its schemas/policy.schema.json marker -- but no
// audit/sync-manifest.json in that same root. Reproduces the "running
// bundle lacks a readable manifest" case `--substitute`'s own doc comment
// describes as effectively unreachable for a full idd-skill clone, but
// real for a vendored-node bundle whose deployment omitted the manifest.
function makeIsolatedOnboardBundle(): string {
  const bundleDir = mkdtempSync(join(tmpdir(), 'idd-onboard-isolated-'));
  mkdirSync(join(bundleDir, 'bin'), { recursive: true });
  mkdirSync(join(bundleDir, 'scripts'), { recursive: true });
  cpSync(BIN_PATH, join(bundleDir, 'bin', 'idd-onboard.mjs'));
  // bin/idd-onboard.mjs spawns scripts/idd-onboard.mjs as a child process
  // via its sibling run-helper.mjs (see src/bin/run-helper.mts) -- without
  // this copy, the outer process itself fails to resolve that import
  // (ERR_MODULE_NOT_FOUND, exit 1) before ever reaching --substitute's
  // own fail-closed logic in the inner process this test targets.
  cpSync(
    join(REPO_ROOT, 'bin', 'run-helper.mjs'),
    join(bundleDir, 'bin', 'run-helper.mjs'),
  );
  const scriptsDir = join(REPO_ROOT, 'scripts');
  for (const entry of readdirSync(scriptsDir)) {
    if (entry.endsWith('.mjs')) {
      cpSync(join(scriptsDir, entry), join(bundleDir, 'scripts', entry));
    }
  }
  // The bundle marker resolveBundleRoot looks for (#3238) -- present, so
  // resolution lands on this isolated root rather than throwing outright.
  cpSync(join(REPO_ROOT, 'schemas'), join(bundleDir, 'schemas'), {
    recursive: true,
  });
  writeFileSync(join(bundleDir, 'package.json'), '{}\n');
  // Deliberately absent: audit/sync-manifest.json.
  return bundleDir;
}

test('bin/idd-onboard.mjs --substitute exits 2 and writes nothing when the running bundle has no readable manifest (#3291 review)', () => {
  const bundleDir = makeIsolatedOnboardBundle();
  const targetRoot = makeFixtureDir();
  writeTemplateFixture(targetRoot);
  const before = snapshotTree(targetRoot);
  try {
    execFileSync(
      process.execPath,
      [
        join(bundleDir, 'bin', 'idd-onboard.mjs'),
        '--substitute',
        '--target',
        targetRoot,
        ...CLI_OVERRIDE_FLAGS,
        '--allow-root',
        tmpdir(),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(
      String(failed.stderr),
      /--substitute could not resolve its own core file set/,
    );
    assert.match(String(failed.stderr), /audit[\\/]sync-manifest\.json/);
  }
  // Fails closed before any write, exactly like the usage-error case above
  // -- never a silent fallback to scanning the whole --target tree.
  assertTreeUnchanged(targetRoot, before);
  rmSync(bundleDir, { recursive: true, force: true });
});

test('bin/idd-onboard.mjs --import --dry-run prints the plan and writes nothing', () => {
  const targetRoot = makeFixtureDir();
  const before = snapshotTree(targetRoot);
  const { status, verdict } = runCliBin([
    '--import',
    '--dry-run',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'dry-run');
  assert.equal(verdict.written, false);
  assert.ok(Array.isArray(verdict.plan) && verdict.plan.length > 0);
  assert.deepEqual(verdict.missingSource, []);
  assert.deepEqual(verdict.blockedOverwrites, []);
  assertTreeUnchanged(targetRoot, before);
});

test('bin/idd-onboard.mjs --import without --dry-run copies exactly the planned set', () => {
  const targetRoot = makeFixtureDir();
  const { status, verdict } = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'apply');
  assert.equal(verdict.written, true);
  const plan = verdict.plan as { targetPath: string }[];
  assert.equal(verdict.filesChanged, plan.length);
  for (const entry of plan) {
    assert.ok(
      existsSync(join(targetRoot, entry.targetPath)),
      `not copied: ${entry.targetPath}`,
    );
  }
});

test('bin/idd-onboard.mjs preserves root AGENTS.md across initial and forced imports while refreshing imported instructions', () => {
  const targetRoot = makeFixtureDir();
  const agentsPath = join(targetRoot, 'AGENTS.md');
  const localAudienceParagraph =
    '# Local agent guidance\n\nAssume readers know GitHub Flow but not this repository automation.\n';
  writeFileSync(agentsPath, localAudienceParagraph);

  const initial = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(initial.status, 0, JSON.stringify(initial.verdict));
  assert.equal(readFileSync(agentsPath, 'utf8'), localAudienceParagraph);

  const importedWorkflow = join(targetRoot, 'docs', 'idd-workflow.md');
  writeFileSync(importedWorkflow, '# Stale imported workflow\n');
  const forced = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--force',
  ]);
  assert.equal(forced.status, 0, JSON.stringify(forced.verdict));
  assert.equal(readFileSync(agentsPath, 'utf8'), localAudienceParagraph);
  assert.equal(
    readFileSync(importedWorkflow, 'utf8'),
    readFileSync(
      join(REPO_ROOT, 'idd-template', 'docs', 'idd-workflow.md'),
      'utf8',
    ),
    'forced import must refresh stale imported instructions from the template',
  );
});

test('bin/idd-onboard.mjs --import verdict omits heldTargets entirely when --hold is not passed (Copilot review, PR #3224)', () => {
  const targetRoot = makeFixtureDir();
  const { status, verdict } = runCliBin([
    '--import',
    '--dry-run',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.ok(
    !Object.hasOwn(verdict, 'heldTargets'),
    'the verdict JSON shape must stay unchanged when --hold is never used',
  );
});

test('bin/idd-onboard.mjs --import --dry-run --hold <path> shows the held entry as skipped, not omitted from the plan', () => {
  const targetRoot = makeFixtureDir();
  const before = snapshotTree(targetRoot);
  const { status, verdict } = runCliBin([
    '--import',
    '--dry-run',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--hold',
    '.cspell.config.yml',
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'dry-run');
  assert.equal(verdict.written, false);
  assert.deepEqual(verdict.heldTargets, ['.cspell.config.yml']);
  const plan = verdict.plan as { targetPath: string; classification: string }[];
  const held = plan.find((e) => e.targetPath === '.cspell.config.yml');
  assert.equal(held?.classification, 'held');
  assertTreeUnchanged(targetRoot, before);
});

test('bin/idd-onboard.mjs --import --hold <path> writes every other planned file but not the held one', () => {
  const targetRoot = makeFixtureDir();
  const { status, verdict } = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--hold',
    '.cspell.config.yml',
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.written, true);
  const plan = verdict.plan as { targetPath: string; classification: string }[];
  const heldCount = plan.filter(
    (entry) => entry.classification === 'held',
  ).length;
  assert.equal(heldCount, 1);
  assert.equal(verdict.filesChanged, plan.length - heldCount);
  assert.ok(!existsSync(join(targetRoot, '.cspell.config.yml')));
  for (const entry of plan) {
    if (entry.classification === 'held') {
      continue;
    }
    assert.ok(
      existsSync(join(targetRoot, entry.targetPath)),
      `not copied: ${entry.targetPath}`,
    );
  }
});

test('bin/idd-onboard.mjs --import --hold <bogus-path> exits 2 naming the bad path', () => {
  const targetRoot = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--import',
        '--source',
        REPO_ROOT,
        '--target',
        targetRoot,
        '--hold',
        'no/such/path.md',
        '--allow-root',
        tmpdir(),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /unknown --hold/);
    assert.match(String(failed.stderr), /no\/such\/path\.md/);
  }
});

test('bin/idd-onboard.mjs --import blocks on a differing existing target file without --force', () => {
  const targetRoot = makeFixtureDir();
  mkdirSync(join(targetRoot, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(targetRoot, '.github', 'idd', 'config.json'),
    '{"stale": true}\n',
  );
  const before = snapshotTree(targetRoot);
  const { status, verdict } = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.written, false);
  assert.ok(
    (verdict.blockedOverwrites as string[]).includes('.github/idd/config.json'),
  );
  assertTreeUnchanged(targetRoot, before);
});

test('bin/idd-onboard.mjs --import blocks on a pre-existing, differing doc-lint config instead of silently replacing it (idd-skill#1860)', () => {
  const targetRoot = makeFixtureDir();
  // Simulate a target repository that already has its own documentation
  // lint configuration, differing from the template's copy.
  writeFileSync(
    join(targetRoot, '.cspell.config.yml'),
    'words:\n  - preexisting\n',
  );
  writeFileSync(join(targetRoot, '.markdownlint.yml'), 'default: false\n');
  writeFileSync(
    join(targetRoot, '.markdownlint-cli2.yaml'),
    'ignores:\n  - vendor/**\n',
  );
  const before = snapshotTree(targetRoot);

  const { status, verdict } = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.written, false);
  const blocked = verdict.blockedOverwrites as string[];
  for (const target of [
    '.cspell.config.yml',
    '.markdownlint.yml',
    '.markdownlint-cli2.yaml',
  ]) {
    assert.ok(
      blocked.includes(target),
      `expected ${target} to be reported as a blocked overwrite instead of silently replaced`,
    );
  }
  // The whole apply is fail-closed on any blocking finding (idd-onboard.mts
  // writes nothing when blockedOverwrites is non-empty), so the adopter's
  // pre-existing config is untouched, not just the 3 doc-lint files.
  assertTreeUnchanged(targetRoot, before);
});

test('bin/idd-onboard.mjs --import --force overwrites a differing existing target file', () => {
  const targetRoot = makeFixtureDir();
  mkdirSync(join(targetRoot, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(targetRoot, '.github', 'idd', 'config.json'),
    '{"stale": true}\n',
  );
  const { status, verdict } = runCliBin([
    '--import',
    '--force',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.written, true);
  assert.equal(
    readFileSync(join(targetRoot, '.github', 'idd', 'config.json'), 'utf8'),
    readFileSync(
      join(REPO_ROOT, 'idd-template', '.github', 'idd', 'config.json'),
      'utf8',
    ),
  );
});

test('bin/idd-onboard.mjs --import --force preserves a customized commands table across a real re-import (#2222)', () => {
  // Reproduces the actual re-import workflow end to end: fresh import,
  // substitute with customized validate commands, then re-import with
  // --force (the only way a real re-import can proceed once any template
  // file differs) must not silently discard those customized rows even
  // though --import always copies .github/idd/config.json byte-for-byte
  // from source.
  const targetRoot = makeFixtureDir();
  execFileSync(process.execPath, [
    BIN_PATH,
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--allow-root',
    tmpdir(),
  ]);
  execFileSync(process.execPath, [
    BIN_PATH,
    '--substitute',
    '--target',
    targetRoot,
    '--repo-name',
    'my-app',
    '--marker-prefix',
    'my-app',
    '--trusted-marker-actor',
    'trusted-user-a',
    '--fix-validate-commands',
    'npx biome check --write (customized)',
    '--pre-push-validate-commands',
    'npx biome check (customized)',
    '--post-fix-validate-commands',
    'npx biome check --write (customized)',
    '--install-deps-command',
    'npm install (customized)',
    '--allow-root',
    tmpdir(),
  ]);

  const { status, verdict } = runCliBin([
    '--import',
    '--force',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.written, true);

  const config = JSON.parse(
    readFileSync(join(targetRoot, '.github', 'idd', 'config.json'), 'utf8'),
  ) as { commands: Record<string, string> };
  // The three validate-command rows survive the re-import unchanged...
  assert.equal(
    config.commands['fix-validate'],
    'npx biome check --write (customized)',
  );
  assert.equal(
    config.commands['pre-push-validate'],
    'npx biome check (customized)',
  );
  assert.equal(
    config.commands['post-fix-validate'],
    'npx biome check --write (customized)',
  );
  // ...and install-deps (#3959) is restored the same way, so the customized
  // install command survives the forced re-import as well.
  assert.equal(config.commands['install-deps'], 'npm install (customized)');

  // A follow-up --substitute converges cleanly and keeps every restored row.
  // Restored rows are operator-owned: an explicit --install-deps-command
  // only fills a placeholder token, so it does not rewrite a restored value.
  const followUp = runCliBin([
    '--substitute',
    '--target',
    targetRoot,
    '--repo-name',
    'my-app',
    '--marker-prefix',
    'my-app',
    '--trusted-marker-actor',
    'trusted-user-a',
  ]);
  assert.equal(followUp.status, 0);
  assert.deepEqual(followUp.verdict.residue, []);
  const finalConfig = JSON.parse(
    readFileSync(join(targetRoot, '.github', 'idd', 'config.json'), 'utf8'),
  ) as { commands: Record<string, string> };
  assert.equal(
    finalConfig.commands['install-deps'],
    'npm install (customized)',
  );
  assert.equal(
    finalConfig.commands['fix-validate'],
    'npx biome check --write (customized)',
  );
});

test('bin/idd-onboard.mjs --import --force leaves a placeholder install-deps as a token, and --substitute resolves it (#3959)', () => {
  // A fresh import never runs --substitute, so config.json still holds the
  // raw token. A forced re-import must not write that token as a literal
  // value: the snapshot drops placeholders, so the token survives and the
  // next --substitute resolves it through the normal flag path.
  const targetRoot = makeFixtureDir();
  execFileSync(process.execPath, [
    BIN_PATH,
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--allow-root',
    tmpdir(),
  ]);
  const { status } = runCliBin([
    '--import',
    '--force',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  const afterReimport = JSON.parse(
    readFileSync(join(targetRoot, '.github', 'idd', 'config.json'), 'utf8'),
  ) as { commands: Record<string, string> };
  assert.equal(
    afterReimport.commands['install-deps'],
    '{{INSTALL_DEPS_COMMAND}}',
  );

  const resolved = runCliBin([
    '--substitute',
    '--target',
    targetRoot,
    '--repo-name',
    'my-app',
    '--marker-prefix',
    'my-app',
    '--trusted-marker-actor',
    'trusted-user-a',
    '--fix-validate-commands',
    'npx biome check --write',
    '--pre-push-validate-commands',
    'npx biome check',
    '--post-fix-validate-commands',
    'npx biome check --write',
    '--install-deps-command',
    'npm ci',
  ]);
  assert.equal(resolved.status, 0);
  const finalConfig = JSON.parse(
    readFileSync(join(targetRoot, '.github', 'idd', 'config.json'), 'utf8'),
  ) as { commands: Record<string, string> };
  assert.equal(finalConfig.commands['install-deps'], 'npm ci');
});

test('bin/idd-onboard.mjs --verify --hold .github/idd/config.json is refused too (#3959)', () => {
  // The fail-closed rule covers the verify path as well. A verify that
  // accepted the hold would report no blocking finding for a config that the
  // overview's command rows need.
  const targetRoot = makeFixtureDir();
  execFileSync(process.execPath, [
    BIN_PATH,
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--allow-root',
    tmpdir(),
  ]);
  rmSync(join(targetRoot, '.github', 'idd', 'config.json'));

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--verify',
      '--source',
      REPO_ROOT,
      '--target',
      targetRoot,
      '--hold',
      '.github/idd/config.json',
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    `${result.stdout}${result.stderr}`,
    /refusing --hold \.github\/idd\/config\.json/u,
  );
});

test('bin/idd-onboard.mjs --import --hold .github/idd/config.json is refused and leaves an existing customized config untouched (#3959)', () => {
  // `--hold` on the policy config is refused outright (fail closed): the
  // overview's command rows read its commands object, so a skipped import
  // would leave them with no source. The refusal must happen before any
  // write, so every customized row, including install-deps, survives
  // byte-for-byte.
  const targetRoot = makeFixtureDir();
  execFileSync(process.execPath, [
    BIN_PATH,
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--allow-root',
    tmpdir(),
  ]);
  execFileSync(process.execPath, [
    BIN_PATH,
    '--substitute',
    '--target',
    targetRoot,
    '--repo-name',
    'my-app',
    '--marker-prefix',
    'my-app',
    '--trusted-marker-actor',
    'trusted-user-a',
    '--fix-validate-commands',
    'npx biome check --write (customized)',
    '--pre-push-validate-commands',
    'npx biome check (customized)',
    '--post-fix-validate-commands',
    'npx biome check --write (customized)',
    '--install-deps-command',
    'npm install (customized)',
    '--allow-root',
    tmpdir(),
  ]);
  const configPath = join(targetRoot, '.github', 'idd', 'config.json');
  const before = readFileSync(configPath, 'utf8');

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--import',
      '--force',
      '--source',
      REPO_ROOT,
      '--target',
      targetRoot,
      '--hold',
      '.github/idd/config.json',
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.notEqual(result.status, 0);
  assert.match(
    `${result.stdout}${result.stderr}`,
    /refusing --hold \.github\/idd\/config\.json/u,
  );

  const after = readFileSync(configPath, 'utf8');
  assert.equal(after, before);
  const config = JSON.parse(after) as { commands: Record<string, string> };
  assert.equal(config.commands['install-deps'], 'npm install (customized)');
  assert.equal(
    config.commands['fix-validate'],
    'npx biome check --write (customized)',
  );
});

test('bin/idd-onboard.mjs --import blocks a non-file target collision even with --force', () => {
  const targetRoot = makeFixtureDir();
  // A directory occupies a declared core-file target path.
  mkdirSync(join(targetRoot, '.github', 'idd', 'config.json'), {
    recursive: true,
  });
  const before = snapshotTree(targetRoot);
  const { status, verdict } = runCliBin([
    '--import',
    '--force',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.written, false);
  assert.ok(
    (verdict.nonFileTargetCollisions as string[]).includes(
      '.github/idd/config.json',
    ),
  );
  assertTreeUnchanged(targetRoot, before);
  // The directory itself must survive untouched (not replaced by a file).
  assert.ok(
    statSync(join(targetRoot, '.github', 'idd', 'config.json')).isDirectory(),
  );
});

test('bin/idd-onboard.mjs --import exits 2 when --source is missing', () => {
  const targetRoot = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [BIN_PATH, '--import', '--target', targetRoot],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /--source/);
  }
});

test('bin/idd-onboard.mjs exits 2 when both --substitute and --import are passed', () => {
  const targetRoot = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [BIN_PATH, '--substitute', '--import', '--target', targetRoot],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /mutually exclusive/);
  }
});

test('bin/idd-onboard.mjs --help lists --profile values sourced from PROFILE_NAMES, not a second hardcoded list', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  for (const profile of PROFILE_NAMES) {
    assert.ok(help.includes(profile), `--help is missing profile: ${profile}`);
  }
});

test('bin/idd-onboard.mjs --help names --allow-root for distribution prepare', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  const lines = help.split('\n').map((line) => line.trim());
  assert.ok(
    lines.some(
      (line) =>
        line.startsWith(
          'node scripts/idd-onboard.mjs --distribution prepare',
        ) && line.includes('[--allow-root <dir>]'),
    ),
    '--help prepare usage line is missing [--allow-root <dir>]',
  );
  assert.ok(
    lines.some(
      (line) =>
        line.includes('--distribution [inspect|prepare|bind]') &&
        line.includes('[--allow-root <dir>]'),
    ),
    '--help general --distribution usage line is missing [--allow-root <dir>]',
  );
  const start = help.indexOf('--distribution (issue #4705):');
  const end = help.indexOf('--substitute (wave 1):');
  assert.ok(start !== -1, '--help is missing the --distribution paragraph');
  assert.ok(end > start, '--help is missing the --substitute paragraph');
  const paragraph = help.slice(start, end);
  assert.ok(
    paragraph.includes('--target'),
    '--distribution paragraph does not name --target',
  );
  assert.ok(
    paragraph.includes('--allow-root <dir>'),
    '--distribution paragraph does not name --allow-root <dir>',
  );
  // The paragraph wraps across lines, so match the confinement rule on
  // whitespace-normalized text.
  const flat = paragraph.replace(/\s+/g, ' ');
  assert.ok(
    paragraph.includes('--source'),
    '--distribution paragraph does not name --source',
  );
  assert.ok(
    flat.includes('working directory'),
    '--distribution paragraph does not name the working directory',
  );
  assert.ok(
    flat.includes('a path elsewhere is refused'),
    '--distribution paragraph does not state that a path elsewhere is refused',
  );
});

test('bin/idd-onboard.mjs --help documents --hold', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /--hold/);
  assert.match(help, /held/);
});

test('bin/idd-onboard.mjs exits 2 when --import is combined with a substitute-only placeholder override', () => {
  const targetRoot = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--import',
        '--source',
        REPO_ROOT,
        '--target',
        targetRoot,
        '--repo-name',
        'my-app',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /substitute-only flag/);
    assert.match(String(failed.stderr), /--repo-name/);
  }
});

test('bin/idd-onboard.mjs exits 2 when --substitute is combined with an import-only flag', () => {
  const targetRoot = makeFixtureDir();
  writeTemplateFixture(targetRoot);
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--substitute',
        '--target',
        targetRoot,
        '--force',
        ...CLI_OVERRIDE_FLAGS,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /import-only flag/);
    assert.match(String(failed.stderr), /--force/);
  }
});

test('bin/idd-onboard.mjs exits 2 when --substitute is combined with --hold', () => {
  const targetRoot = makeFixtureDir();
  writeTemplateFixture(targetRoot);
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--substitute',
        '--target',
        targetRoot,
        '--hold',
        '.cspell.config.yml',
        ...CLI_OVERRIDE_FLAGS,
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /import-only flag/);
    assert.match(String(failed.stderr), /--hold/);
  }
});

// ---------------------------------------------------------------------------
// Wave 3: --verify (post-import verification, reusing doctor drift checks)
// ---------------------------------------------------------------------------

/**
 * Import the real core file set from REPO_ROOT into `targetRoot`, then
 * substitute every placeholder with `ALL_OVERRIDES`, producing a target
 * tree that should pass `--verify` cleanly (the same two-stage flow
 * `idd-template/ONBOARDING.md` documents).
 */
function importAndSubstitute(targetRoot: string): void {
  const importPlan = buildImportPlan(REPO_ROOT, targetRoot);
  applyImportPlan(REPO_ROOT, targetRoot, importPlan);
  const resolution = resolvePlaceholderValues(targetRoot, ALL_OVERRIDES);
  const subPlan = buildSubstitutionPlan(
    scanPlaceholderTokens(targetRoot),
    resolution,
  );
  applySubstitutionPlan(targetRoot, subPlan);
}

/**
 * Rewrite `targetRoot`'s already-imported `.github/idd/config.json` to set
 * (or, with `helperRuntime: undefined`, remove) its `helperRuntime` key —
 * the same read-mutate-rewrite pattern the `--record-policy` tests below
 * use directly, reused here for the `checkPackagePinWarning` (#2987)
 * fixtures.
 */
function setHelperRuntime(
  targetRoot: string,
  helperRuntime: Record<string, unknown> | undefined,
): void {
  const configPath = join(targetRoot, '.github', 'idd', 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8')) as Record<
    string,
    unknown
  >;
  if (helperRuntime === undefined) {
    delete config.helperRuntime;
  } else {
    config.helperRuntime = helperRuntime;
  }
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);
}

test('checkManifestCompleteness reports no gap for a fully imported target', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const result = checkManifestCompleteness(REPO_ROOT, targetRoot);
  assert.deepEqual(result.missingSource, []);
  assert.deepEqual(result.missingTarget, []);
});

test('checkManifestCompleteness reports a deleted manifest file as missingTarget', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  rmSync(
    join(targetRoot, '.github', 'instructions', 'idd-work.instructions.md'),
  );
  const result = checkManifestCompleteness(REPO_ROOT, targetRoot);
  assert.deepEqual(result.missingSource, []);
  assert.ok(
    result.missingTarget.includes(
      '.github/instructions/idd-work.instructions.md',
    ),
  );
});

test('checkManifestCompleteness reports a manifest file missing from a corrupt --source tree', () => {
  // A `--source` idd-skill tree that is itself incomplete: resolveImportFiles's
  // own missingSource only ever surfaces a vendored-node bundle resolution
  // failure, so this must check every declared sourcePath directly against
  // sourceRoot (the same fileExists check buildImportPlan already performs)
  // rather than trusting resolveImportFiles's missingSource alone. Build a
  // minimal source tree (the manifest plus every declared file, not a full
  // repo copy) so the test stays fast.
  const corruptSourceRoot = makeFixtureDir();
  mkdirSync(join(corruptSourceRoot, 'audit'), { recursive: true });
  cpSync(
    join(REPO_ROOT, 'audit', 'sync-manifest.json'),
    join(corruptSourceRoot, 'audit', 'sync-manifest.json'),
  );
  const resolved = resolveImportFiles(REPO_ROOT);
  for (const file of resolved.files) {
    const dest = join(corruptSourceRoot, file.sourcePath);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(REPO_ROOT, file.sourcePath), dest);
  }
  const missingFile = resolved.files[0];
  assert.ok(missingFile, 'resolveImportFiles must declare at least one file');
  rmSync(join(corruptSourceRoot, missingFile.sourcePath));

  const targetRoot = makeFixtureDir();
  const result = checkManifestCompleteness(corruptSourceRoot, targetRoot);
  assert.ok(result.missingSource.includes(missingFile.sourcePath));
});

test('checkManifestCompleteness checks every file resolveImportFiles declares, not a forked subset', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const resolved = resolveImportFiles(REPO_ROOT);
  // Delete every declared file's target one at a time is too slow; instead
  // assert the check surfaces a real declared file as missing (proving it
  // is drawn from the same list resolveImportFiles produces, not a second,
  // possibly incomplete, hardcoded one).
  const sample = resolved.files[0];
  assert.ok(sample, 'resolveImportFiles must declare at least one file');
  rmSync(join(targetRoot, sample.targetPath));
  const result = checkManifestCompleteness(REPO_ROOT, targetRoot);
  assert.ok(result.missingTarget.includes(sample.targetPath));
});

test('checkManifestCompleteness forwards --profile to resolveImportFiles, covering the larger vendored-node file set', () => {
  const targetRoot = makeFixtureDir();
  const importPlan = buildImportPlan(REPO_ROOT, targetRoot, {
    profile: 'vendored-node',
  });
  applyImportPlan(REPO_ROOT, targetRoot, importPlan);
  const resolution = resolvePlaceholderValues(targetRoot, ALL_OVERRIDES);
  const subPlan = buildSubstitutionPlan(
    scanPlaceholderTokens(targetRoot),
    resolution,
  );
  applySubstitutionPlan(targetRoot, subPlan);

  const defaultFileCount = resolveImportFiles(REPO_ROOT).files.length;
  const vendoredFileCount = resolveImportFiles(REPO_ROOT, 'vendored-node').files
    .length;
  assert.ok(
    vendoredFileCount > defaultFileCount,
    'the vendored-node profile must declare more files than the default profile',
  );

  // Passing the same --profile the target was actually imported with must
  // check the larger declared set, not silently fall back to the default.
  const result = checkManifestCompleteness(
    REPO_ROOT,
    targetRoot,
    'vendored-node',
  );
  assert.deepEqual(result.missingTarget, []);
});

test('runVerify excludes held missing targets while keeping other gaps blocking', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const heldTargets = ['.cspell.config.yml', '.markdownlint.yml'];
  for (const targetPath of heldTargets) {
    rmSync(join(targetRoot, targetPath));
  }

  const heldResult = runVerify(REPO_ROOT, targetRoot, undefined, heldTargets);
  assert.deepEqual(heldResult.manifestCompleteness.missingTarget, []);
  assert.equal(heldResult.blocking, false);

  const notHeldResult = runVerify(REPO_ROOT, targetRoot);
  assert.deepEqual(
    [...notHeldResult.manifestCompleteness.missingTarget].sort(),
    [...heldTargets].sort(),
  );
  assert.equal(notHeldResult.blocking, true);
});

// #3291: a file the manifest never imported -- LEFTOVER.md at the
// target root -- is exactly the pre-fix bug shape (issue reproduction:
// an adopter-owned src/greeting.mustache). Its tokens must land in
// outOfScopeTokens, never residue/unknownTokens, and --substitute must
// never plan a rewrite for it.
test('checkPlaceholderResidue reports an out-of-manifest file under outOfScopeTokens, never residue/unknownTokens', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  writeFileSync(
    join(targetRoot, 'LEFTOVER.md'),
    '{{REPO_NAME}} and {{SOME_ADOPTER_TOKEN}} remain\n',
  );
  const result = checkPlaceholderResidue(targetRoot, CORE_SCAN_SCOPE);
  assert.deepEqual(
    result.residue.filter((entry) => entry.file === 'LEFTOVER.md'),
    [],
  );
  assert.deepEqual(
    result.unknownTokens.filter((entry) => entry.file === 'LEFTOVER.md'),
    [],
  );
  assert.ok(
    result.outOfScopeTokens.some(
      (entry) =>
        entry.file === 'LEFTOVER.md' && entry.token === '{{REPO_NAME}}',
    ),
  );
  assert.ok(
    result.outOfScopeTokens.some(
      (entry) =>
        entry.file === 'LEFTOVER.md' &&
        entry.token === '{{SOME_ADOPTER_TOKEN}}',
    ),
  );
});

// #3291 regression (issue AC): an unresolved known token left in an
// IN-SCOPE manifest file (never an adopter-owned one) must still block.
test('checkPlaceholderResidue still classifies an unresolved token in an in-scope manifest file as blocking residue', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const inScopePath = join(targetRoot, '.markdownlint.yml');
  writeFileSync(
    inScopePath,
    `${readFileSync(inScopePath, 'utf8')}\n# {{REPO_NAME}}\n`,
  );
  const result = checkPlaceholderResidue(targetRoot, CORE_SCAN_SCOPE);
  assert.ok(
    result.residue.some(
      (entry) =>
        entry.file === '.markdownlint.yml' && entry.token === '{{REPO_NAME}}',
    ),
  );
  assert.deepEqual(
    result.outOfScopeTokens.filter(
      (entry) => entry.file === '.markdownlint.yml',
    ),
    [],
  );
});

test('checkPlaceholderResidue reports nothing for a fully substituted target', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const result = checkPlaceholderResidue(targetRoot, CORE_SCAN_SCOPE);
  assert.deepEqual(result.residue, []);
  assert.deepEqual(result.outOfScopeTokens, []);
});

test('#1924 regression: importing the real template keeps the meta-docs literal', () => {
  // The three real idd-template/docs meta-docs carry live {{TOKEN}}
  // worked examples today (the field-reported corruption source), so this
  // exercises the actual distributed files rather than a synthetic
  // fixture.
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  for (const relativePath of SCAN_EXCLUDED_PATHS) {
    const sourceBytes = readFileSync(
      join(REPO_ROOT, 'idd-template', ...relativePath.split('/')),
    );
    const targetBytes = readFileSync(
      join(targetRoot, ...relativePath.split('/')),
    );
    assert.ok(
      sourceBytes.equals(targetBytes),
      `byte mismatch after import+substitute: ${relativePath}`,
    );
  }
  // --verify's residue check must not read their surviving tokens as
  // unresolved placeholders.
  const result = checkPlaceholderResidue(targetRoot, CORE_SCAN_SCOPE);
  assert.deepEqual(result.residue, []);
});

test('checkStaleImportSignal reuses idd-doctor findMissingWorktreeHardening and reports nothing for an up-to-date import', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const result = checkStaleImportSignal(targetRoot);
  assert.deepEqual(result.missing, []);
});

test('checkStaleImportSignal reports a missing B1 self-check section', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const workPath = join(
    targetRoot,
    '.github',
    'instructions',
    'idd-work.instructions.md',
  );
  const withoutSelfCheck = readFileSync(workPath, 'utf8').replace(
    /^### B1 self-check\b[\s\S]*?(?=\n## )/m,
    '',
  );
  assert.notEqual(withoutSelfCheck, readFileSync(workPath, 'utf8'));
  writeFileSync(workPath, withoutSelfCheck);
  const result = checkStaleImportSignal(targetRoot);
  assert.ok(
    result.missing.includes('idd-work B1 self-check section'),
    `expected the missing self-check section to be reported, got: ${JSON.stringify(result.missing)}`,
  );
});

test('runVerify never lets the stale-import signal contribute to blocking', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const workPath = join(
    targetRoot,
    '.github',
    'instructions',
    'idd-work.instructions.md',
  );
  writeFileSync(workPath, 'stale content with no recognized sections\n');
  const result = runVerify(REPO_ROOT, targetRoot);
  assert.ok(result.staleImportSignal.missing.length > 0);
  assert.equal(result.blocking, false);
});

test('runVerify blocks when manifest completeness or placeholder residue fails', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  rmSync(join(targetRoot, '.github', 'idd', 'config.json'));
  const missingManifestFile = runVerify(REPO_ROOT, targetRoot);
  assert.equal(missingManifestFile.blocking, true);

  // #3291 regression: an unresolved token in an IN-SCOPE manifest file
  // (never an adopter-owned one outside it) still blocks via runVerify.
  const residueRoot = makeFixtureDir();
  importAndSubstitute(residueRoot);
  const inScopePath = join(residueRoot, '.markdownlint.yml');
  writeFileSync(
    inScopePath,
    `${readFileSync(inScopePath, 'utf8')}\n# {{REPO_NAME}}\n`,
  );
  const residueResult = runVerify(REPO_ROOT, residueRoot);
  assert.equal(residueResult.blocking, true);
  assert.ok(
    residueResult.placeholderResidue.residue.some(
      (entry) => entry.file === '.markdownlint.yml',
    ),
  );

  // #3291: a token OUTSIDE the manifest never blocks -- it is reported
  // under outOfScopeTokens instead.
  const outOfScopeRoot = makeFixtureDir();
  importAndSubstitute(outOfScopeRoot);
  writeFileSync(join(outOfScopeRoot, 'LEFTOVER.md'), '{{REPO_NAME}}\n');
  const outOfScopeResult = runVerify(REPO_ROOT, outOfScopeRoot);
  assert.equal(outOfScopeResult.blocking, false);
  assert.ok(
    outOfScopeResult.placeholderResidue.outOfScopeTokens.some(
      (entry) => entry.file === 'LEFTOVER.md',
    ),
  );
});

// ---------------------------------------------------------------------------
// checkPackagePinWarning / runVerify's packagePinWarning field (#2987)
// ---------------------------------------------------------------------------

test('checkPackagePinWarning keeps ephemeral-npx when a launcher is configured (idd-skill#3830)', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, { profile: 'ephemeral-npx', launcher: 'auto' });
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.profile, 'ephemeral-npx');
  assert.equal(result.applicable, true);
});

test('checkPackagePinWarning warns for package-manager with no packageSpec configured', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, { profile: 'package-manager' });
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.profile, 'package-manager');
  assert.equal(result.applicable, true);
  assert.equal(result.packageSpecConfigured, false);
  assert.ok(result.warning !== null);
  assert.match(result.warning as string, /mutable default archive URL/);
  assert.match(
    result.warning as string,
    /docs\/onboarding\/policy-decisions\.md#helper-runtime-profile/,
  );
  // #3052 review: package-manager's emitted commands are bare `idd-*` bin
  // names -- only its install command / devDependencies entry resolve the
  // pin, never the invocation string itself (unlike ephemeral-npx below).
  // The subject is the profile itself, not "helper commands" (a second
  // review round: a shared "helper commands ... install" subject/verb
  // pairing is a category error for this profile).
  assert.match(
    result.warning as string,
    /the "package-manager" helper runtime profile installs its helper dependency from/,
  );
  assert.doesNotMatch(result.warning as string, /resolve against/);
});

test('checkPackagePinWarning warns for ephemeral-npx with no packageSpec configured', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, { profile: 'ephemeral-npx' });
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.profile, 'ephemeral-npx');
  assert.equal(result.applicable, true);
  assert.equal(result.packageSpecConfigured, false);
  assert.ok(result.warning !== null);
  assert.match(result.warning as string, /mutable default archive URL/);
  // ephemeral-npx embeds the pin directly in its own invocation string
  // (`npx --yes --package <spec> idd-*`), unlike package-manager above.
  assert.match(result.warning as string, /resolve against/);
});

test('checkPackagePinWarning warns for user-global with no packageSpec configured', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, { profile: 'user-global' });
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.profile, 'user-global');
  assert.equal(result.applicable, true);
  assert.equal(result.packageSpecConfigured, false);
  assert.ok(result.warning !== null);
  assert.match(result.warning as string, /mutable default archive URL/);
  // user-global installs the operator's global copy, so its warning names the
  // operator install instead of a repository dependency or invocation string.
  assert.match(
    result.warning as string,
    /installs its helper bins for the operator/,
  );
});

test('checkPackagePinWarning reports no warning once packageSpec is configured', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, {
    profile: 'package-manager',
    packageSpec: 'https://example.com/pinned-idd-skill.tgz',
  });
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.applicable, true);
  assert.equal(result.packageSpecConfigured, true);
  assert.equal(result.warning, null);
});

test('checkPackagePinWarning never warns for instructions-only (the default template has no helperRuntime key)', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.profile, 'instructions-only');
  assert.equal(result.applicable, false);
  assert.equal(result.warning, null);
});

test('checkPackagePinWarning never warns for vendored-node even with no packageSpec configured', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, { profile: 'vendored-node' });
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.profile, 'vendored-node');
  assert.equal(result.applicable, false);
  assert.equal(result.warning, null);
});

test('checkPackagePinWarning falls back to instructions-only/no-warning for an unsupported profile string (fail-closed, matches idd-doctor.mts convention)', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, { profile: 'not-a-real-profile' });
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.profile, 'instructions-only');
  assert.equal(result.applicable, false);
  assert.equal(result.warning, null);
});

test('checkPackagePinWarning falls back to instructions-only/no-warning when packageSpec fails the shell-safe pattern (whole helperRuntime record is invalid, fail-closed)', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, {
    profile: 'package-manager',
    packageSpec: 'invalid spec with spaces',
  });
  const result = checkPackagePinWarning(targetRoot);
  assert.equal(result.profile, 'instructions-only');
  assert.equal(result.applicable, false);
  assert.equal(result.warning, null);
});

/** A tiny idd-skill source whose manifest is exactly `files`. */
function writeDriftManifest(root: string, files: Record<string, string>): void {
  mkdirSync(join(root, 'audit'), { recursive: true });
  writeFileSync(
    join(root, 'audit', 'sync-manifest.json'),
    JSON.stringify({
      generatedBlocks: [
        {
          id: 'idd-template-core-files',
          paths: Object.keys(files),
        },
      ],
    }),
  );
  for (const [relativePath, content] of Object.entries(files)) {
    const absolute = join(root, ...relativePath.split('/'));
    mkdirSync(dirname(absolute), { recursive: true });
    writeFileSync(absolute, content);
  }
}

const DRIFT_SCHEMA = 'schemas/widget.schema.json';
const DRIFT_FIXTURE = 'fixtures/schemas/widget.valid.json';
const DRIFT_MODULE = 'src/scripts/producer.mts';
const DRIFT_UNRELATED = 'src/scripts/unrelated.mts';

function driftFiles(
  schema: string,
  moduleText: string,
): Record<string, string> {
  return {
    [DRIFT_SCHEMA]: schema,
    [DRIFT_FIXTURE]: '{ "ok": true }\n',
    [DRIFT_MODULE]: moduleText,
    [DRIFT_UNRELATED]: 'export const unrelated = true;\n',
  };
}

function fixtureGitEnv(): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) {
      delete env[key];
    }
  }
  return env;
}

function commitFixtureBaseline(root: string, message = 'baseline'): void {
  const options = { stdio: 'ignore' as const, env: fixtureGitEnv() };
  execFileSync('git', ['init', '--initial-branch=main', root], options);
  execFileSync(
    'git',
    ['-C', root, 'config', 'user.email', 'fixture@example.com'],
    options,
  );
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Fixture'], options);
  execFileSync('git', ['-C', root, 'add', '.'], options);
  execFileSync(
    'git',
    ['-C', root, 'commit', '--no-gpg-sign', '-m', message],
    options,
  );
}

test('checkHeldSchemaDrift flags a held module that references a changed schema', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
  assert.match(String(result.warning), /widget\.schema\.json/);
  const verify = runVerify(sourceRoot, targetRoot, undefined, [DRIFT_MODULE]);
  assert.equal(verify.blocking, false);
  assert.equal(verify.heldSchemaDrift.findings.length, 1);
});

test('checkHeldSchemaDrift compares a post-import target with its Git baseline', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  commitFixtureBaseline(targetRoot);
  execFileSync('git', ['-C', targetRoot, 'branch', 'release+candidate'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  // Simulate --import copying the non-held schema after the baseline commit.
  writeFileSync(join(targetRoot, DRIFT_SCHEMA), '{ "version": 2 }\n');
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
    targetBaseRef: 'release+candidate',
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
  const verify = runVerify(
    sourceRoot,
    targetRoot,
    undefined,
    [DRIFT_MODULE],
    'release+candidate',
  );
  assert.equal(verify.heldSchemaDrift.findings.length, 1);
});

test('checkHeldSchemaDrift resolves a peeled pre-import ref only once', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  commitFixtureBaseline(targetRoot);
  execFileSync(
    'git',
    [
      '-C',
      targetRoot,
      'commit',
      '--allow-empty',
      '--no-gpg-sign',
      '-m',
      'checkpoint',
    ],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  writeFileSync(join(targetRoot, DRIFT_SCHEMA), '{ "version": 2 }\n');
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
    targetBaseRef: 'HEAD^',
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift treats Git baseline paths with glob characters literally', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const schemaPath = 'schemas/widget[1].schema.json';
  const moduleText = `import { schema } from '${schemaPath}';\n`;
  writeDriftManifest(sourceRoot, {
    [schemaPath]: '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    [schemaPath]: '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  commitFixtureBaseline(targetRoot);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
    targetBaseRef: 'HEAD',
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift reads Git baseline blobs larger than 32 MiB', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  const baselineSchema = 'a'.repeat(33 * 1024 * 1024);
  writeDriftManifest(sourceRoot, {
    [DRIFT_SCHEMA]: `${baselineSchema}source`,
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    [DRIFT_SCHEMA]: baselineSchema,
    [DRIFT_MODULE]: moduleText,
  });
  commitFixtureBaseline(targetRoot);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift falls back for an unborn Git target', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  execFileSync('git', ['init', '--initial-branch=main', targetRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
  assert.doesNotThrow(() =>
    runVerify(sourceRoot, targetRoot, undefined, [DRIFT_MODULE]),
  );
});

test('checkHeldSchemaDrift rejects an explicit baseline for a non-Git target', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  assert.throws(
    () =>
      checkHeldSchemaDrift(sourceRoot, targetRoot, {
        hold: [DRIFT_MODULE],
        targetBaseRef: 'HEAD',
      }),
    /--target-base-ref requires a Git target: HEAD/,
  );
});

test('checkHeldSchemaDrift validates an explicit baseline without held files', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', ''));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', ''));
  commitFixtureBaseline(targetRoot);
  assert.throws(
    () =>
      checkHeldSchemaDrift(sourceRoot, targetRoot, {
        targetBaseRef: 'missing-ref',
      }),
    /--target-base-ref does not resolve to a commit/,
  );
});

test('checkHeldSchemaDrift fails when an existing Git HEAD cannot resolve', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  execFileSync('git', ['init', '--initial-branch=main', targetRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', targetRoot, 'config', 'user.email', 'fixture@example.com'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  execFileSync('git', ['-C', targetRoot, 'config', 'user.name', 'Fixture'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync('git', ['-C', targetRoot, 'add', '.'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', targetRoot, 'commit', '--no-gpg-sign', '-m', 'baseline'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  writeFileSync(
    join(targetRoot, '.git', 'refs', 'heads', 'main'),
    `${'0'.repeat(40)}\n`,
  );
  assert.throws(
    () =>
      checkHeldSchemaDrift(sourceRoot, targetRoot, {
        hold: [DRIFT_MODULE],
      }),
    /unable to resolve Git target baseline/,
  );
});

test('checkHeldSchemaDrift fails when a Git baseline blob cannot be read', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  execFileSync('git', ['init', '--initial-branch=main', targetRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', targetRoot, 'config', 'user.email', 'fixture@example.com'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  execFileSync('git', ['-C', targetRoot, 'config', 'user.name', 'Fixture'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync('git', ['-C', targetRoot, 'add', '.'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', targetRoot, 'commit', '--no-gpg-sign', '-m', 'baseline'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  const blobOid = execFileSync(
    'git',
    ['-C', targetRoot, 'rev-parse', `HEAD:${DRIFT_SCHEMA}`],
    { encoding: 'utf8', env: fixtureGitEnv() },
  ).trim();
  rmSync(
    join(targetRoot, '.git', 'objects', blobOid.slice(0, 2), blobOid.slice(2)),
  );
  assert.throws(
    () =>
      checkHeldSchemaDrift(sourceRoot, targetRoot, {
        hold: [DRIFT_MODULE],
      }),
    /Command failed:.*git.*show/iu,
  );
});

test('checkHeldSchemaDrift reads baseline blobs larger than the child-process default buffer', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  const sourceSchema = `{ "version": 2, "payload": "${'a'.repeat(2 * 1024 * 1024)}" }\n`;
  const targetSchema = `{ "version": 1, "payload": "${'b'.repeat(2 * 1024 * 1024)}" }\n`;
  writeDriftManifest(sourceRoot, driftFiles(sourceSchema, moduleText));
  writeDriftManifest(targetRoot, driftFiles(targetSchema, moduleText));
  execFileSync('git', ['init', '--initial-branch=main', targetRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', targetRoot, 'config', 'user.email', 'fixture@example.com'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  execFileSync('git', ['-C', targetRoot, 'config', 'user.name', 'Fixture'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync('git', ['-C', targetRoot, 'add', '.'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', targetRoot, 'commit', '--no-gpg-sign', '-m', 'baseline'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  writeFileSync(join(targetRoot, DRIFT_SCHEMA), sourceSchema);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift flags a directory-scanning held module', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = [
    "import { readdirSync } from 'node:fs';",
    "const schemaFiles = readdirSync('schemas');",
    'export { schemaFiles };',
    '',
  ].join('\n');
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift ignores bare enumeration words', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "const list = 'schemas';\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores similarly named scanned directories', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "import { readdirSync } from 'node:fs';\nreaddirSync('schemas-old');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift preserves scan directory names containing API words', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const schemaPath = 'fixtures/schemas/readdirSync/widget.valid.json';
  const moduleText = "readdirSync('fixtures/schemas/readdirSync');\n";
  const sourceFiles = {
    [schemaPath]: '{ "version": 2 }\n',
    [DRIFT_FIXTURE]: '{ "ok": true }\n',
    [DRIFT_MODULE]: moduleText,
    [DRIFT_UNRELATED]: 'export const unrelated = true;\n',
  };
  const targetFiles = {
    [schemaPath]: '{ "version": 1 }\n',
    [DRIFT_FIXTURE]: '{ "ok": true }\n',
    [DRIFT_MODULE]: moduleText,
    [DRIFT_UNRELATED]: 'export const unrelated = true;\n',
  };
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: schemaPath, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects join-based directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "import { join } from 'node:path';\nimport { readdirSync } from 'node:fs';\nreaddirSync(join(root, 'schemas'));\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects multi-segment join-based directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "import { join } from 'node:path';\nimport { readdirSync } from 'node:fs';\nreaddirSync(join(root, 'fixtures', 'schemas'));\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects relative resolve-based directory scans', () => {
  for (const moduleText of [
    "readdirSync(resolve(root, 'fixtures', 'schemas'));\n",
    "readdirSync(path.resolve(root, 'fixtures', 'schemas'));\n",
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
    const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
    sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
    targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
    writeDriftManifest(sourceRoot, sourceFiles);
    writeDriftManifest(targetRoot, targetFiles);
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift resolves module-relative resolve directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "readdirSync(resolve(import.meta.dirname, '..', '..', 'schemas'));\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift does not treat absolute resolve segments as target paths', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "readdirSync(resolve(root, '/fixtures', 'schemas'));\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift combines literal directory-scan path fragments', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "readdirSync('fixtures/' + 'schemas');\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves conditional path branches before concatenation', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync(enabled ? 'schemas/' + '*.json' : 'fixtures/' + '*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift expands conditional paths inside concatenation', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('schemas/' + (enabled ? '*.json' : '*.yaml'));\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift expands conditional paths inside joins', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync(join('schemas', enabled ? '*.json' : '*.yaml'));\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift matches the outer colon in nested conditionals', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync(enabled ? nested ? 'schemas/' + '*.json' : 'fixtures/' + '*.json' : 'other/' + '*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects multiline directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { join } from 'node:path';
import { readdirSync } from 'node:fs';
readdirSync(
  join(root, 'schemas'),
);
`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift ignores regex literals that mention directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "const pattern = /readdirSync('schemas')/;\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after control-flow parentheses', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "if (ok) /readdirSync('schemas')/.test(text);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after prefix keywords', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "await /readdirSync('schemas')/.test(text);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after export default', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "export default /readdirSync('schemas')/;\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after block statements', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "if (ok) {}\n/readdirSync('schemas')/.test(text);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after standalone blocks', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "{} /readdirSync('schemas')/.test(text);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after break and continue', () => {
  for (const keyword of ['break', 'continue']) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `while (ok) { ${keyword}\n/readdirSync('schemas')/.test(text); }\n`;
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, []);
  }
});

test('checkHeldSchemaDrift ignores regex literals after debugger', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "debugger\n/readdirSync('schemas')/.test(text);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores directory-scan API-shaped identifiers', () => {
  for (const identifier of ['foo$readdirSync', 'this.#readdirSync']) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `${identifier}('schemas');\n`;
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, []);
  }
});

test('checkHeldSchemaDrift detects computed directory-scan members', () => {
  for (const moduleText of [
    "fs['readdirSync']('schemas');\n",
    'fs["readdirSync"]?.(\'schemas\');\n',
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift detects scans after postfix updates', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "counter++ / readdirSync('schemas').length / divisor;\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift recognizes static computed option keys', () => {
  for (const key of ["['cwd']", '[`cwd`]']) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `globSync('*.json', { ${key}: 'schemas' });\n`;
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift respects later option spreads', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('*.json', { cwd: 'other', ...{ cwd: 'schemas' } });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift preserves scans before ASI-separated blocks', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "readdirSync('schemas')\n{ const marker = true; }\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift keeps scans visible after an object literal', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "try {} finally {}; const ratio = {} / readdirSync('schemas').length / divisor;\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift keeps scans visible after a function expression', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "const ratio = function () {} / readdirSync('schemas').length / divisor;\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift keeps scans visible after a class expression', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "const ratio = class {} / readdirSync('schemas').length / divisor;\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift keeps scans visible after an else-if block', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "if (ok) {} else if (later) {}; const ratio = {} / readdirSync('schemas').length / divisor;\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift ignores regex literals after class declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "class Parser {} /readdirSync('schemas')/.test(text);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after decorated class declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "@sealed\nclass Parser {} /readdirSync('schemas')/.test(text);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after function declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "function helper() {} /readdirSync('schemas')/.test(input);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after block-nested function declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "if (ok) { function helper() {} /readdirSync('schemas')/.test(input); }\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores newline-formatted method declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "class Scanner { globSync(pattern = 'schemas/*')\n{} }\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after typed function declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "function helper(): void {} /readdirSync('schemas')/.test(input);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after labeled blocks', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "label: {} /readdirSync('schemas')/.test(input);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after switch case blocks', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "switch (kind) { case 1: {} /readdirSync('schemas')/.test(input); }\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after bindingless catch bodies', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "try {} catch {} /readdirSync('schemas')/.test(input);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift keeps directory-scan API matching case-sensitive', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "ReaddirSync('schemas');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift detects recursive glob scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/**/*.json');\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects recursive scans of a parent directory', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "readdirSync('fixtures', { recursive: true });\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift unwraps TypeScript assertions on scan options', () => {
  for (const recursiveExpression of [
    'true as const',
    '(true)',
    '(true as const)',
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `readdirSync('fixtures', { recursive: ${recursiveExpression} });\n`;
    const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
    const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
    sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
    targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
    writeDriftManifest(sourceRoot, sourceFiles);
    writeDriftManifest(targetRoot, targetFiles);
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift treats recursive scans of the repository root as broad', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "readdirSync('.', { recursive: true });\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift ignores recursive option text inside strings', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "readdirSync('fixtures', { note: 'recursive: true' });\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores nested recursive options', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "readdirSync('fixtures', { metadata: { recursive: true } });\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift resolves module-relative directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "readdirSync(join(import.meta.dirname, '..', '..', 'schemas'));\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves recursive options after nested path calls', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "readdirSync(join(root, 'fixtures'), { recursive: true });\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects glob scans that set cwd', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('*.json', { cwd: join(root, 'schemas') });\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift ignores cwd and exclude options for non-glob scans', () => {
  for (const moduleText of [
    "readdirSync('schemas', { cwd: 'fixtures' });\n",
    "readdirSync('schemas', { exclude: ['schemas'] });\n",
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift preserves grouped glob pattern arrays', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync((['schemas/*.schema.json', 'fixtures/*.json']));\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift does not treat a literal glob directory as recursive', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores directory-scan declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "function readdirSync(path = 'fixtures') {}\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores typed method declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "const scanner = { readdirSync(path = 'fixtures'): string[] { return []; } };\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift recognizes directory scans used as ternary operands', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "const files = enabled ? readdirSync('schemas') : [];\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects opendir directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "opendirSync('schemas');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift resolves module-relative glob cwd paths', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('*.json', { cwd: join(import.meta.dirname, '..', '..', 'schemas') });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift isolates cwd from later option strings', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('*.json', { cwd: 'schemas', exclude: ['fixtures'] });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    'fixtures/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    'fixtures/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift treats an empty glob cwd as the target root', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/*.json', { cwd: '' });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift treats an undefined glob cwd as the target root', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/*.json', { cwd: undefined });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift resolves a bare module-relative glob cwd', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('../../schemas/*.json', { cwd: import.meta.dirname });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift resolves slash-prefixed module-relative fragments', () => {
  for (const moduleText of [
    "globSync(import.meta.dirname + '/../../schemas/*.json');\n",
    "globSync('*.json', { cwd: import.meta.dirname + '/../../schemas' });\n",
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    writeDriftManifest(sourceRoot, {
      'schemas/widget.json': '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      'schemas/widget.json': '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      {
        schemaOrFixturePath: 'schemas/widget.json',
        heldModulePath: DRIFT_MODULE,
      },
    ]);
  }
});

test('checkHeldSchemaDrift keeps standalone absolute fragments absolute', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('*.json', { cwd: enabled ? import.meta.dirname : '/../../schemas' });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift resolves slash-prefixed join fragments', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync(join(import.meta.dirname, '/../../schemas/*.schema.json'));\n";
  writeDriftManifest(sourceRoot, {
    [DRIFT_SCHEMA]: '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    [DRIFT_SCHEMA]: '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects optional-chain scan calls', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync?.('schemas/*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects non-null asserted scan calls', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync!('schemas/*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift keeps glob array patterns separate from path joins', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync(['schemas/@(a|b).json', 'schemas/c*.json']);\n";
  const sourceFiles = {
    'schemas/a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  };
  const targetFiles = {
    'schemas/a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  };
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/a.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves independent array patterns around concatenations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync(['schemas/*.json', prefix + '*.json']);\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift ignores nested cwd properties in glob options', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('schemas/*.json', { metadata: { cwd: 'fixtures' } });\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift matches grouped directory-scan callees', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "(fs.globSync)('schemas/*.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift routes star extglobs through the regex matcher', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/*(a|b).json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/aa.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/aa.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/aa.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift keeps extglob separators inside character classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/@(a[|]b|c).json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/a|b.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/a|b.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/a|b.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift rejects extglob alternatives that cross segments', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/@(x/a|b).json');\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/x/a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/x/a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift rejects ambiguous repeating extglobs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const relativePath = `schemas/${'a'.repeat(64)}b.json`;
  const moduleText = "globSync('schemas/+(a|aa)b.json');\n";
  writeDriftManifest(sourceRoot, {
    [relativePath]: '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    [relativePath]: '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift rejects nested repeating extglobs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const relativePath = `schemas/${'a'.repeat(30)}.json`;
  const moduleText = "globSync('schemas/+(+(a))b.json');\n";
  writeDriftManifest(sourceRoot, {
    [relativePath]: '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    [relativePath]: '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores closing parentheses inside extglob classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/@(a[)]x|b).json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/a)x.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/a)x.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/a)x.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift detects generic scan calls', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "scanDirectory<Entry>('schemas');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects generic scan calls with function types', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "scanDirectory<(value: string) => string>('schemas');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift detects generic scan calls across line breaks', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "scanDirectory<\nEntry\n>('schemas');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift resolves static directory-scan import aliases', () => {
  for (const [specifier, apiName] of [
    ['node:fs', 'globSync'],
    ['fs', 'globSync'],
    ['node:fs/promises', 'readdir'],
    ['fs/promises', 'readdir'],
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `import { ${apiName} as find } from '${specifier}';\nfind('schemas/*.json');\n`;
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift masks import aliases in raw template segments', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "import { globSync as find } from 'node:fs';\nconst message = `x find('schemas/*.json') " +
    '${' +
    'enabled}`;\n';
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift resolves renamed CommonJS scan bindings', () => {
  for (const [specifier, apiName] of [
    ['node:fs', 'globSync'],
    ['fs', 'globSync'],
    ['node:fs/promises', 'readdir'],
    ['fs/promises', 'readdir'],
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `const { ${apiName}: find } = require('${specifier}');\nfind('schemas/*.json');\n`;
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift resolves defaulted CommonJS scan bindings', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "const { globSync: find = fallback } = require('node:fs');\nfind('schemas/*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift resolves direct scan-function aliases', () => {
  for (const declaration of [
    'const find = globSync;',
    'const unused = 1, find = globSync;',
    'const find: typeof globSync = globSync;',
    'const find = globSync as typeof globSync;',
    'const find = (globSync as typeof globSync);',
    'export const find = globSync;',
    "const find = require('node:fs').globSync;",
    'const find =\n  globSync;',
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `import { globSync } from 'node:fs';\n${declaration}\nfind('schemas/*.json');\n`;
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift resolves scan aliases assigned after declaration', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "import { globSync } from 'node:fs';\nlet find;\nfind = globSync;\nfind('schemas/*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift resolves namespace-qualified scan aliases', () => {
  for (const moduleText of [
    "import * as fs from 'node:fs';\nconst find = fs.globSync;\nfind('schemas/*.json');\n",
    "import * as fs from 'node:fs';\nconst find = fs.globSync.bind(fs);\nfind('schemas/*.json');\n",
    "import { globSync } from 'node:fs';\nconst find = globSync.bind(null);\nfind('schemas/*.json');\n",
    "import fs from 'node:fs';\nconst find = fs.globSync;\nfind('schemas/*.json');\n",
    "import fs from 'node:fs';\nconst find = fs?.globSync;\nfind('schemas/*.json');\n",
    "import fs, { globSync as find } from 'node:fs';\nfind('schemas/*.json');\n",
    "import * as fs from 'node:fs';\nconst find = fs['globSync'];\nfind('schemas/*.json');\n",
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift ignores regex literals after generic function declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "function helper<T>(): void {} /readdirSync('schemas')/.test(input);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after block-nested classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "if (ok) { class Parser {} /readdirSync('schemas')/.test(input); }\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores regex literals after nested generic function declarations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "function helper<T extends Promise<string>>(): void {} /readdirSync('schemas')/.test(input);\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores angle brackets inside generic string types', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `scanDirectory<{ marker: ">" }>('schemas');\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift decodes JavaScript path escapes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/\\x77*.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift matches decoded literal glob candidates', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/\\x77.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/w.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/w.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/w.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift preserves String.raw template escapes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = 'globSync(String.raw`schemas/\\x77*.json`);\n';
  writeDriftManifest(sourceRoot, {
    'schemas/x77.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/x77.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/x77.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift recognizes quoted cwd option keys', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('*.json', { 'cwd': 'schemas' });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift ignores cwd text inside option strings', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/*.json', { note: 'cwd: fixtures' });\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift does not retain raw glob candidates when cwd is set', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('schemas/*.json', { cwd: join(root, 'fixtures') });\n";
  const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
  targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift tracks fixtures derived from scanned schema names', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const invalidFixture = 'fixtures/schemas/widget.invalid.json';
  const moduleText = [
    "const schemaFiles = readdirSync(join(root, 'schemas'));",
    'const validFixture = `fixtures/schemas/$' + '{name}.valid.json`;',
    'const invalidFixture = `fixtures/schemas/$' + '{name}.invalid.json`;',
  ].join('\n');
  const sourceFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "ok": false }\n';
  sourceFiles[invalidFixture] = '{ "ok": false }\n';
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  targetFiles[invalidFixture] = '{ "ok": true }\n';
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: invalidFixture,
      heldModulePath: DRIFT_MODULE,
    },
    {
      schemaOrFixturePath: DRIFT_FIXTURE,
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift honors selective glob filters', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/policy*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift anchors basename globs to the scanned directory', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift honors glob exclusions', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('schemas/*.json', { exclude: ['schemas/widget*.json'] });\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift does not infer function-valued exclusions', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('schemas/*.json', { exclude: path => path.endsWith('.json') });\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift normalizes relative directory scan paths', () => {
  for (const moduleText of [
    "readdirSync('./schemas');\n",
    "readdirSync('schemas/');\n",
    "globSync('./schemas/*.json');\n",
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    writeDriftManifest(
      sourceRoot,
      driftFiles('{ "version": 2 }\n', moduleText),
    );
    writeDriftManifest(
      targetRoot,
      driftFiles('{ "version": 1 }\n', moduleText),
    );
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift supports glob character classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[w]*.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift treats escaped class hyphens literally', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `${String.raw`globSync('schemas/[a\\-z].json');`}\n`;
  writeDriftManifest(sourceRoot, {
    'schemas/c.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/c.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift parses escaped delimiters in scan literals', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const schemaPath = "schemas/foo'bar.schema.json";
  const moduleText = `${String.raw`globSync('schemas/foo\'bar*.json');`}\n`;
  writeDriftManifest(sourceRoot, {
    [schemaPath]: '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    [schemaPath]: '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: schemaPath, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves UTF-16 code-unit ordinary class semantics', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[!a].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift supports POSIX glob character classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/widget[[:digit:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget2.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget2.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget2.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift keeps the dotfile guard for mixed character classes', () => {
  for (const [pattern, relativePath, expected] of [
    ['schemas/[a.]foo.json', 'schemas/.foo.json', []],
    [
      'schemas/[.]foo.json',
      'schemas/.foo.json',
      [
        {
          schemaOrFixturePath: 'schemas/.foo.json',
          heldModulePath: DRIFT_MODULE,
        },
      ],
    ],
  ] as const) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `globSync('${pattern}');\n`;
    writeDriftManifest(sourceRoot, {
      [relativePath]: '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      [relativePath]: '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, expected);
  }
});

test('checkHeldSchemaDrift preserves POSIX space matches', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/widget[[:space:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget .json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget .json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget .json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift preserves POSIX blank matches', () => {
  for (const relativePath of [
    'schemas/widget .json',
    'schemas/widget\u00a0.json',
    'schemas/widget\u2003.json',
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = "globSync('schemas/widget[[:blank:]].json');\n";
    writeDriftManifest(sourceRoot, {
      [relativePath]: '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      [relativePath]: '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: relativePath, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift preserves Unicode POSIX alpha matches', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[[:alpha:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/é.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/é.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/é.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves astral question matches after POSIX classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[[:alpha:]]?.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/a🙂.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/a🙂.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/a🙂.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift preserves astral question matches before POSIX classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/?[[:alpha:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/🙂a.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift preserves astral questions across literals before POSIX classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/?x[[:alpha:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂xa.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂xa.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/🙂xa.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift counts multiple questions by code point beside POSIX classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/??[[:alpha:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift preserves Unicode POSIX digit matches', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[[:digit:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/١.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/١.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/١.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves Unicode POSIX graph matches', () => {
  for (const relativePath of ['schemas/é.json', 'schemas/🙂.json']) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = "globSync('schemas/[[:graph:]].json');\n";
    writeDriftManifest(sourceRoot, {
      [relativePath]: '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      [relativePath]: '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: relativePath, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift preserves astral ordinary character-class matches', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[!a]*.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/🙂.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves astral classes beside POSIX classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[!a][[:alpha:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/🙂a.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift preserves astral classes across literals before POSIX classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[!a]x[[:alpha:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂xa.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂xa.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/🙂xa.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift does not widen classes before extglob stars', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[!a]*(a|b).json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift preserves UTF-16 splitting across adjacent classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[!a][!a]*.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/🙂.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves Unicode POSIX punctuation matches', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[[:punct:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/¿.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/¿.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/¿.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift follows Node print-class semantics', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[[:print:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/\t.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/\t.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/\t.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift keeps ASCII POSIX classes in code-unit mode', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/?[[:ascii:]].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift preserves UTF-16 code-unit question glob semantics', () => {
  for (const [pattern, relativePath, expected] of [
    ['schemas/?.json', 'schemas/🙂.json', []],
    [
      'schemas/?*.json',
      'schemas/🙂.json',
      [
        {
          schemaOrFixturePath: 'schemas/🙂.json',
          heldModulePath: DRIFT_MODULE,
        },
      ],
    ],
    [
      'schemas/??.json',
      'schemas/🙂.json',
      [
        {
          schemaOrFixturePath: 'schemas/🙂.json',
          heldModulePath: DRIFT_MODULE,
        },
      ],
    ],
    [
      'schemas/*?.json',
      'schemas/🙂.json',
      [
        {
          schemaOrFixturePath: 'schemas/🙂.json',
          heldModulePath: DRIFT_MODULE,
        },
      ],
    ],
    [
      'schemas/*??.json',
      'schemas/ab.json',
      [
        {
          schemaOrFixturePath: 'schemas/ab.json',
          heldModulePath: DRIFT_MODULE,
        },
      ],
    ],
    [
      'schemas/??.json',
      'schemas/ab.json',
      [
        {
          schemaOrFixturePath: 'schemas/ab.json',
          heldModulePath: DRIFT_MODULE,
        },
      ],
    ],
  ] as const) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `globSync('${pattern}');\n`;
    writeDriftManifest(sourceRoot, {
      [relativePath]: '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      [relativePath]: '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, expected);
  }
});

test('checkHeldSchemaDrift backtracks mid-segment globstars before question runs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/**??.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/ab.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/ab.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/ab.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift keeps fixed-width question globs beyond the risk cap', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/?????.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/abcde.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/abcde.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/abcde.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift bounds pathological ordinary-star globs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const pattern = `${'*a'.repeat(20)}b`;
  const moduleText = `globSync('schemas/${pattern}');\n`;
  const relativePath = `schemas/${'a'.repeat(40)}.json`;
  writeDriftManifest(sourceRoot, {
    [relativePath]: '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    [relativePath]: '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  assert.doesNotThrow(() =>
    checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    }),
  );
});

test('checkHeldSchemaDrift lets a star consume one directory segment', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/*/*.json');\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/schemas/widget.valid.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/schemas/widget.valid.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'fixtures/schemas/widget.valid.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift bounds ordinary brace alternative expansion', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const pattern = `${'{a,b}'.repeat(12)}.json`;
  const relativePath = `schemas/${'a'.repeat(12)}.json`;
  const moduleText = `globSync('schemas/${pattern}');\n`;
  writeDriftManifest(sourceRoot, {
    [relativePath]: '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    [relativePath]: '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  assert.deepEqual(
    checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    }).findings,
    [{ schemaOrFixturePath: relativePath, heldModulePath: DRIFT_MODULE }],
  );
});

test('checkHeldSchemaDrift does not let brace overflow suppress exclusions', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const alternatives = Array.from(
    { length: 1025 },
    (_, index) => `item${index}`,
  ).join(',');
  const moduleText = `globSync('schemas/*.json', { exclude: ['schemas/{${alternatives}}.json'] });\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  assert.deepEqual(
    checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    }).findings,
    [{ schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE }],
  );
});

test('checkHeldSchemaDrift excludes dotfiles from wildcard glob matches', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/*.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/.hidden.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/.hidden.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift excludes dotfiles from leading negated classes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[!a]*.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/.hidden.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/.hidden.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift keeps glob classes within one path segment', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/*[!a]*.json');\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/x/a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/x/a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift does not let mid-segment globstars cross directories', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/foo**bar.json');\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/foo/nested.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/foo/nested.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift lets terminal globstars traverse directories', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/**');\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'fixtures/schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift applies literal directory exclusions to descendants', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('**/*.json', { exclude: ['schemas'] });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift keeps malformed glob regexes advisory-only', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[z-a].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  assert.doesNotThrow(() =>
    checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    }),
  );
  assert.deepEqual(
    checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    }).findings,
    [],
  );
});

test('checkHeldSchemaDrift resolves import.meta.url directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "readdirSync(new URL('../../schemas', import.meta.url));\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves question runs before optional extglobs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/??(a|b).json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/a.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift backtracks optional extglobs before question runs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/?(a|b)??.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/aa.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/aa.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/aa.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift does not widen question globs before extglob stars', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/?*(a|b).schema.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/🙂.schema.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/🙂.schema.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift supports brace and extglob directory scans', () => {
  for (const pattern of [
    '{schemas,fixtures}/**/*.json',
    '@(schemas|fixtures)/**/*.json',
    '?(schemas|fixtures)/**/*.json',
    '*(schemas|fixtures)/**/*.json',
    '+(schemas|fixtures)/**/*.json',
    '!(other)/**/*.json',
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `globSync('${pattern}');\n`;
    const sourceFiles = driftFiles('{ "version": 2 }\n', moduleText);
    const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
    sourceFiles[DRIFT_FIXTURE] = '{ "version": 2 }\n';
    targetFiles[DRIFT_FIXTURE] = '{ "version": 1 }\n';
    writeDriftManifest(sourceRoot, sourceFiles);
    writeDriftManifest(targetRoot, targetFiles);
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift preserves segment context in brace alternatives', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/x{*,y}.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/x.foo.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/x.foo.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/x.foo.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift preserves suffixes inside brace alternatives', () => {
  for (const [relativePath, expected] of [
    ['schemas/foo.json', []],
    [
      'schemas/bar.json',
      [
        {
          schemaOrFixturePath: 'schemas/bar.json',
          heldModulePath: DRIFT_MODULE,
        },
      ],
    ],
  ] as const) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = "globSync('schemas/{!(foo),bar}.json');\n";
    writeDriftManifest(sourceRoot, {
      [relativePath]: '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      [relativePath]: '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, expected);
  }
});

test('checkHeldSchemaDrift supports numeric and alphabetic brace ranges', () => {
  for (const [pattern, relativePath] of [
    ['schemas/widget{1..3}.json', 'schemas/widget2.json'],
    ['schemas/{a..c}.json', 'schemas/b.json'],
    ['schemas/{a..e..2}.json', 'schemas/c.json'],
    ['schemas/{a..c..-2}.json', 'schemas/c.json'],
    ['schemas/{c..a..2}.json', 'schemas/a.json'],
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `globSync('${pattern}');\n`;
    writeDriftManifest(sourceRoot, {
      [relativePath]: '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      [relativePath]: '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: relativePath, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift follows numeric range direction and signed padding', () => {
  for (const [pattern, relativePath] of [
    ['schemas/widget{1..3..-2}.json', 'schemas/widget3.json'],
    ['schemas/widget{3..1..2}.json', 'schemas/widget1.json'],
    ['schemas/widget{-2..2}.json', 'schemas/widget1.json'],
    ['schemas/widget{-02..2}.json', 'schemas/widget001.json'],
  ]) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = `globSync('${pattern}');\n`;
    writeDriftManifest(sourceRoot, {
      [relativePath]: '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      [relativePath]: '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: relativePath, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift matches glob classes with a leading closing bracket', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/[]a].json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/a.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/a.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/a.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift keeps trailing-slash globs directory-only', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/**/');\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift keeps non-expanding brace groups literal', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/{widget}.json');\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift applies negative extglob suffixes', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/!(widget).json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift backtracks negative extglobs before question runs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/!(a|b)??.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/aa.json': '{ "version": 2 }\n',
    'schemas/cc.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/aa.json': '{ "version": 1 }\n',
    'schemas/cc.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/aa.json', heldModulePath: DRIFT_MODULE },
    { schemaOrFixturePath: 'schemas/cc.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift excludes dotfiles from negative extglobs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/!(foo).json');\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/.hidden.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/.hidden.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift excludes dotfiles from negative extglobs with dot alternatives', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('fixtures/!(.foo).json');\n";
  writeDriftManifest(sourceRoot, {
    'fixtures/.bar.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'fixtures/.bar.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift matches nested negative extglobs like Node glob', () => {
  for (const relativePath of ['schemas/a.json', 'schemas/b.json']) {
    const sourceRoot = makeFixtureDir();
    const targetRoot = makeFixtureDir();
    const moduleText = "globSync('schemas/!(@(a|b)).json');\n";
    writeDriftManifest(sourceRoot, {
      [relativePath]: '{ "version": 2 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    writeDriftManifest(targetRoot, {
      [relativePath]: '{ "version": 1 }\n',
      [DRIFT_MODULE]: moduleText,
    });
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: relativePath, heldModulePath: DRIFT_MODULE },
    ]);
  }
});

test('checkHeldSchemaDrift preserves suffixes in nested negative extglobs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "globSync('@(widget|!(other)).schema.json', { cwd: 'schemas' });\n";
  writeDriftManifest(sourceRoot, {
    'schemas/other.schema.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/other.schema.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift expands braces before repeating extglobs', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/+(a|{b,c}).json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/bc.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/bc.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift bounds large extglob brace expansions', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const repeatedAlternatives = '{a,b}'.repeat(11);
  const moduleText = `globSync('schemas/+(${repeatedAlternatives}).json');\n`;
  writeDriftManifest(sourceRoot, {
    'schemas/aaaaaaaaaaa.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/aaaaaaaaaaa.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/aaaaaaaaaaa.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift bounds direct brace range expansion', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/{1..1000000000}.json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/1.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/1.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: 'schemas/1.json', heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift preserves extglobs after adjacent stars', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "globSync('schemas/**(a|b).json');\n";
  writeDriftManifest(sourceRoot, {
    'schemas/widget.json': '{ "version": 2 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  writeDriftManifest(targetRoot, {
    'schemas/widget.json': '{ "version": 1 }\n',
    [DRIFT_MODULE]: moduleText,
  });
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    {
      schemaOrFixturePath: 'schemas/widget.json',
      heldModulePath: DRIFT_MODULE,
    },
  ]);
});

test('checkHeldSchemaDrift detects directory scans inside template interpolations', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    'const message = `found $' + "{readdirSync('schemas').length}`;\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift ignores commented directory scans', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    "// readdirSync('schemas')\n/* readdirSync('schemas') */\n";
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift ignores directory scans mentioned in strings', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText =
    'const message = "call readdirSync(\'schemas\') for diagnostics";\n';
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift surfaces Git discovery failures for Git targets', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeFileSync(join(targetRoot, '.git'), 'gitdir: /missing/fixture-repo\n');
  assert.throws(
    () =>
      checkHeldSchemaDrift(sourceRoot, targetRoot, {
        hold: [DRIFT_MODULE],
      }),
    /unable to inspect Git target baseline/,
  );
});

test('checkHeldSchemaDrift reads a nested Git target baseline from its target root', () => {
  const sourceRoot = makeFixtureDir();
  const outerRoot = makeFixtureDir();
  const targetRoot = join(outerRoot, 'nested-target');
  mkdirSync(targetRoot, { recursive: true });
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  mkdirSync(join(outerRoot, 'schemas'), { recursive: true });
  writeFileSync(join(outerRoot, DRIFT_SCHEMA), '{ "version": 2 }\n');
  execFileSync('git', ['init', '--initial-branch=main', outerRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', outerRoot, 'config', 'user.email', 'fixture@example.com'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  execFileSync('git', ['-C', outerRoot, 'config', 'user.name', 'Fixture'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync('git', ['-C', outerRoot, 'add', '.'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', outerRoot, 'commit', '--no-gpg-sign', '-m', 'baseline'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  writeFileSync(join(targetRoot, DRIFT_SCHEMA), '{ "version": 2 }\n');
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
  ]);
});

test('checkHeldSchemaDrift ignores ambient Git repository overrides', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const overrideRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  writeDriftManifest(
    overrideRoot,
    driftFiles('{ "version": 2 }\n', moduleText),
  );
  for (const root of [targetRoot, overrideRoot]) {
    execFileSync('git', ['init', '--initial-branch=main', root], {
      stdio: 'ignore',
      env: fixtureGitEnv(),
    });
    execFileSync(
      'git',
      ['-C', root, 'config', 'user.email', 'fixture@example.com'],
      { stdio: 'ignore', env: fixtureGitEnv() },
    );
    execFileSync('git', ['-C', root, 'config', 'user.name', 'Fixture'], {
      stdio: 'ignore',
      env: fixtureGitEnv(),
    });
    execFileSync('git', ['-C', root, 'add', '.'], {
      stdio: 'ignore',
      env: fixtureGitEnv(),
    });
    execFileSync(
      'git',
      ['-C', root, 'commit', '--no-gpg-sign', '-m', 'baseline'],
      { stdio: 'ignore', env: fixtureGitEnv() },
    );
  }
  writeFileSync(join(targetRoot, DRIFT_SCHEMA), '{ "version": 2 }\n');
  const previousGitEnvironment = {
    GIT_DIR: process.env.GIT_DIR,
    GIT_ALTERNATE_OBJECT_DIRECTORIES:
      process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES,
    GIT_CEILING_DIRECTORIES: process.env.GIT_CEILING_DIRECTORIES,
    GIT_NAMESPACE: process.env.GIT_NAMESPACE,
    GIT_QUARANTINE_PATH: process.env.GIT_QUARANTINE_PATH,
    GIT_REPLACE_REF_BASE: process.env.GIT_REPLACE_REF_BASE,
    GIT_NO_REPLACE_OBJECTS: process.env.GIT_NO_REPLACE_OBJECTS,
  };
  process.env.GIT_DIR = join(overrideRoot, '.git');
  process.env.GIT_ALTERNATE_OBJECT_DIRECTORIES = join(
    overrideRoot,
    '.git',
    'objects',
  );
  process.env.GIT_CEILING_DIRECTORIES = join(targetRoot, '..');
  process.env.GIT_NAMESPACE = 'outside-target';
  process.env.GIT_QUARANTINE_PATH = join(overrideRoot, '.git', 'objects');
  process.env.GIT_REPLACE_REF_BASE = 'refs/replace/';
  process.env.GIT_NO_REPLACE_OBJECTS = '0';
  try {
    const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
      hold: [DRIFT_MODULE],
      targetBaseRef: 'HEAD',
    });
    assert.deepEqual(result.findings, [
      { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE },
    ]);
  } finally {
    for (const [key, value] of Object.entries(previousGitEnvironment)) {
      if (value === undefined) {
        delete process.env[key as keyof NodeJS.ProcessEnv];
      } else {
        process.env[key as keyof NodeJS.ProcessEnv] = value;
      }
    }
  }
});

test('checkHeldSchemaDrift ignores Git baseline non-file collisions', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  execFileSync('git', ['init', '--initial-branch=main', targetRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', targetRoot, 'config', 'user.email', 'fixture@example.com'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  execFileSync('git', ['-C', targetRoot, 'config', 'user.name', 'Fixture'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync('git', ['-C', targetRoot, 'add', '.'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', targetRoot, 'commit', '--no-gpg-sign', '-m', 'baseline'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  rmSync(join(targetRoot, DRIFT_SCHEMA));
  mkdirSync(join(targetRoot, DRIFT_SCHEMA));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
    targetBaseRef: 'HEAD',
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift rejects Git baseline symlinks', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const outsideRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const targetSchema = join(targetRoot, DRIFT_SCHEMA);
  const outsideSchema = join(outsideRoot, 'baseline-schema.json');
  writeFileSync(outsideSchema, '{ "version": 1 }\n');
  rmSync(targetSchema);
  symlinkSync(outsideSchema, targetSchema);
  commitFixtureBaseline(targetRoot);
  rmSync(targetSchema);
  writeFileSync(targetSchema, '{ "version": 1 }\n');
  assert.throws(
    () =>
      checkHeldSchemaDrift(sourceRoot, targetRoot, {
        hold: [DRIFT_MODULE],
      }),
    /Git target baseline path is not a regular file/,
  );
});

test('checkHeldSchemaDrift does not flag a schema and its referencing module updated together', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `const schemaPath = '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(
    targetRoot,
    driftFiles(
      '{ "version": 1 }\n',
      `${moduleText}// updated with the schema\n`,
    ),
  );
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, { hold: [] });
  assert.deepEqual(result.findings, []);
  assert.equal(result.warning, null);
});

test('checkHeldSchemaDrift does not flag a schema that is itself held', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `const schemaPath = '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_SCHEMA, DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift does not flag a held module that does not reference the changed schema', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `const schemaPath = '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_UNRELATED],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift matches a fixture basename and stays advisory on the CLI', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = "const fixture = 'widget.valid.json';\n";
  const sourceFiles = driftFiles('{ "version": 1 }\n', moduleText);
  sourceFiles[DRIFT_FIXTURE] = '{ "ok": false }\n';
  const targetFiles = driftFiles('{ "version": 1 }\n', moduleText);
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_FIXTURE, heldModulePath: DRIFT_MODULE },
  ]);
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    sourceRoot,
    '--target',
    targetRoot,
    '--hold',
    DRIFT_MODULE,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.blocking, false);
  const heldSchemaDrift = verdict.heldSchemaDrift as {
    findings: { schemaOrFixturePath: string }[];
  };
  assert.equal(heldSchemaDrift.findings.length, 1);
  assert.equal(heldSchemaDrift.findings[0]?.schemaOrFixturePath, DRIFT_FIXTURE);
});

test('checkHeldSchemaDrift ignores a src tree reached through a symlinked ancestor', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const outside = makeFixtureDir();
  const moduleText = `const schemaPath = '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  mkdirSync(join(outside, 'scripts'), { recursive: true });
  writeFileSync(join(outside, 'scripts', 'producer.mts'), moduleText);
  rmSync(join(targetRoot, 'src'), { recursive: true });
  symlinkSync(outside, join(targetRoot, 'src'));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift does not treat a symlinked schema directory as changed content', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const outside = makeFixtureDir();
  const moduleText = `const schemaPath = '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  mkdirSync(join(outside, 'schemas'), { recursive: true });
  writeFileSync(
    join(outside, 'schemas', 'widget.schema.json'),
    '{ "version": 9 }\n',
  );
  rmSync(join(targetRoot, 'schemas'), { recursive: true });
  symlinkSync(join(outside, 'schemas'), join(targetRoot, 'schemas'));
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [DRIFT_MODULE],
  });
  assert.deepEqual(result.findings, []);
});

test('checkHeldSchemaDrift flags a held vendored scripts/*.mjs module', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const modulePath = 'scripts/producer.mjs';
  const moduleText = `const schemaPath = '${DRIFT_SCHEMA}';\n`;
  const sourceFiles = {
    [DRIFT_SCHEMA]: '{ "version": 2 }\n',
    [modulePath]: moduleText,
  };
  const targetFiles = {
    [DRIFT_SCHEMA]: '{ "version": 1 }\n',
    [modulePath]: moduleText,
  };
  writeDriftManifest(sourceRoot, sourceFiles);
  writeDriftManifest(targetRoot, targetFiles);
  const result = checkHeldSchemaDrift(sourceRoot, targetRoot, {
    hold: [modulePath],
  });
  assert.deepEqual(result.findings, [
    { schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: modulePath },
  ]);
});

test('runVerify exposes packagePinWarning without letting it affect blocking', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, { profile: 'package-manager' });
  const result = runVerify(REPO_ROOT, targetRoot);
  assert.equal(result.blocking, false);
  assert.equal(result.packagePinWarning.applicable, true);
  assert.ok(result.packagePinWarning.warning !== null);
});

// ---------------------------------------------------------------------------
// CLI (acceptance criteria) — --verify
// ---------------------------------------------------------------------------

test('bin/idd-onboard.mjs --verify exits 0 with no blocking finding for a fully onboarded target', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'verify');
  assert.equal(verdict.blocking, false);
  assert.deepEqual(
    (verdict.manifestCompleteness as { missingTarget: string[] }).missingTarget,
    [],
  );
  assert.deepEqual(
    (verdict.placeholderResidue as { residue: unknown[] }).residue,
    [],
  );
});

test('bin/idd-onboard.mjs --verify wires --target-base-ref through the CLI', () => {
  const sourceRoot = makeFixtureDir();
  const targetRoot = makeFixtureDir();
  const moduleText = `import { schema } from '${DRIFT_SCHEMA}';\n`;
  writeDriftManifest(sourceRoot, driftFiles('{ "version": 2 }\n', moduleText));
  writeDriftManifest(targetRoot, driftFiles('{ "version": 1 }\n', moduleText));
  commitFixtureBaseline(targetRoot);
  writeFileSync(join(targetRoot, DRIFT_SCHEMA), '{ "version": 2 }\n');
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    sourceRoot,
    '--target',
    targetRoot,
    '--hold',
    DRIFT_MODULE,
    '--target-base-ref',
    'HEAD',
  ]);
  assert.equal(status, 0);
  assert.deepEqual(
    (verdict.heldSchemaDrift as { findings: unknown[] }).findings,
    [{ schemaOrFixturePath: DRIFT_SCHEMA, heldModulePath: DRIFT_MODULE }],
  );
});

test('bin/idd-onboard.mjs --verify exits 1 and names the missing file when the manifest is incomplete', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  rmSync(join(targetRoot, '.github', 'idd', 'config.json'));
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.blocking, true);
  assert.ok(
    (
      verdict.manifestCompleteness as { missingTarget: string[] }
    ).missingTarget.includes('.github/idd/config.json'),
  );
});

test('bin/idd-onboard.mjs --verify exits 1 and names the file when an onboarding placeholder is unresolved in an in-scope manifest file', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const inScopePath = join(targetRoot, '.markdownlint.yml');
  writeFileSync(
    inScopePath,
    `${readFileSync(inScopePath, 'utf8')}\n# {{REPO_NAME}}\n`,
  );
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.blocking, true);
  const residue = (
    verdict.placeholderResidue as { residue: { file: string }[] }
  ).residue;
  assert.ok(residue.some((entry) => entry.file === '.markdownlint.yml'));
});

// #3291: the pre-fix bug shape (issue reproduction) -- a known onboarding
// token in a file OUTSIDE the imported manifest must never block --verify.
test('bin/idd-onboard.mjs --verify exits 0 for a known token found outside the imported manifest', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  writeFileSync(join(targetRoot, 'LEFTOVER.md'), '{{REPO_NAME}}\n');
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.blocking, false);
  const outOfScopeTokens = (
    verdict.placeholderResidue as { outOfScopeTokens: { file: string }[] }
  ).outOfScopeTokens;
  assert.ok(outOfScopeTokens.some((entry) => entry.file === 'LEFTOVER.md'));
});

test('bin/idd-onboard.mjs --verify exits 0 even when the stale-import signal fires (informational only)', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  writeFileSync(
    join(targetRoot, '.github', 'instructions', 'idd-work.instructions.md'),
    'stale content with no recognized sections\n',
  );
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.blocking, false);
  assert.ok(
    (verdict.staleImportSignal as { missing: string[] }).missing.length > 0,
  );
});

test('bin/idd-onboard.mjs --verify exits 0 and exposes a non-blocking package-pin warning when packageSpec is absent (#2987)', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, { profile: 'package-manager' });
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.blocking, false);
  const packagePinWarning = verdict.packagePinWarning as {
    profile: string;
    applicable: boolean;
    packageSpecConfigured: boolean;
    warning: string | null;
  };
  assert.equal(packagePinWarning.profile, 'package-manager');
  assert.equal(packagePinWarning.applicable, true);
  assert.equal(packagePinWarning.packageSpecConfigured, false);
  assert.match(
    String(packagePinWarning.warning),
    /mutable default archive URL/,
  );
});

test('bin/idd-onboard.mjs --verify reports no package-pin warning once packageSpec is configured (#2987)', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  setHelperRuntime(targetRoot, {
    profile: 'ephemeral-npx',
    packageSpec: 'https://example.com/pinned-idd-skill.tgz',
  });
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.blocking, false);
  const packagePinWarning = verdict.packagePinWarning as {
    packageSpecConfigured: boolean;
    warning: string | null;
  };
  assert.equal(packagePinWarning.packageSpecConfigured, true);
  assert.equal(packagePinWarning.warning, null);
});

test('bin/idd-onboard.mjs --verify exits 2 when --source is missing', () => {
  const targetRoot = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [BIN_PATH, '--verify', '--target', targetRoot],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /--source/);
  }
});

test('bin/idd-onboard.mjs --verify --profile vendored-node passes for a target imported with that profile', () => {
  const targetRoot = makeFixtureDir();
  const { status: importStatus } = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--profile',
    'vendored-node',
  ]);
  assert.equal(importStatus, 0);
  runCliBin(['--substitute', '--target', targetRoot, ...CLI_OVERRIDE_FLAGS]);

  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--profile',
    'vendored-node',
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.blocking, false);
  // #3238 regression: this fixture has no package.json (makeFixtureDir is a
  // bare mkdtemp), matching the reported bug's precondition exactly -- every
  // cataloged helper must still load and print --help via the shared
  // resolveBundleRoot marker-first fix.
  const helperLoad = verdict.helperLoad as {
    applicable: boolean;
    probed: string[];
    failed: unknown[];
  };
  assert.equal(helperLoad.applicable, true);
  assert.deepEqual(helperLoad.failed, []);
  assert.ok(helperLoad.probed.length > 0);
});

test('checkHelperLoad reports not applicable and spawns nothing for a non-vendored-node profile', () => {
  // Import the vendored-node bundle itself, so every cataloged helper file
  // genuinely exists under targetRoot -- proving the assertions below hold
  // because of the profile check, not merely because there is nothing to
  // probe.
  const targetRoot = makeFixtureDir();
  const importPlan = buildImportPlan(REPO_ROOT, targetRoot, {
    profile: 'vendored-node',
  });
  applyImportPlan(REPO_ROOT, targetRoot, importPlan);

  for (const profile of [
    undefined,
    'package-manager',
    'ephemeral-npx',
    'instructions-only',
  ]) {
    const result = checkHelperLoad(targetRoot, profile);
    assert.equal(result.applicable, false);
    assert.deepEqual(result.probed, []);
    assert.deepEqual(result.failed, []);
  }
});

test('checkHelperLoad refuses to spawn an entryPath reached only through a symlinked ancestor directory (PR #3303 Copilot review)', () => {
  // fileExists()'s lstatSync only protects the leaf path component -- a
  // symlinked ancestor directory (here, targetRoot/scripts itself) is
  // still followed during ordinary path resolution, so a real file
  // reached only through it must never be spawned as though it were a
  // normal file under --target.
  const targetRoot = makeFixtureDir();
  const outsideDir = makeFixtureDir();
  const catalog = buildCommandCatalog();
  const command = catalog.find((c) => c.id === 'select-desynced-index');
  assert.ok(command, 'expected select-desynced-index in the catalog');
  const leafName = command.entryPath.split('/').pop();
  assert.ok(leafName, 'expected a non-empty leaf filename');
  writeFileSync(
    join(outsideDir, leafName),
    "console.log('should never run');\n",
  );
  symlinkSync(outsideDir, join(targetRoot, 'scripts'));

  const result = checkHelperLoad(targetRoot, 'vendored-node');
  assert.equal(result.applicable, true);
  assert.deepEqual(result.probed, []);
  const failure = result.failed.find(
    (entry) => entry.entryPath === command.entryPath,
  );
  assert.ok(
    failure,
    `expected ${command.entryPath} in helperLoad.failed (symlinked ancestor)`,
  );
  assert.match(failure.reason, /symlinked ancestor/);
});

test('bin/idd-onboard.mjs --verify reports a broken vendored helper in helperLoad without flagging manifestCompleteness (#3238)', () => {
  const targetRoot = makeFixtureDir();
  const { status: importStatus } = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--profile',
    'vendored-node',
  ]);
  assert.equal(importStatus, 0);
  runCliBin(['--substitute', '--target', targetRoot, ...CLI_OVERRIDE_FLAGS]);

  // select-desynced-index is a standalone cataloged helper: no other
  // cataloged entryPath imports it (verified by grep before picking it), so
  // corrupting it in isolation produces exactly one helperLoad failure
  // rather than a cascade through a shared dependency.
  const catalog = buildCommandCatalog();
  const brokenCommand = catalog.find(
    (command) => command.id === 'select-desynced-index',
  );
  assert.ok(brokenCommand, 'expected select-desynced-index in the catalog');
  const brokenPath = join(targetRoot, brokenCommand.entryPath);
  assert.ok(
    existsSync(brokenPath),
    `${brokenCommand.entryPath} must exist in the imported target`,
  );
  writeFileSync(
    brokenPath,
    "throw new Error('#3238 test fixture: load-time failure');\n",
  );

  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--profile',
    'vendored-node',
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.blocking, true);
  const helperLoad = verdict.helperLoad as {
    failed: { id: string; entryPath: string; reason: string }[];
  };
  // select-desynced-index has no other cataloged importer (verified above),
  // so corrupting it in isolation must produce exactly one failure, not a
  // cascade through a shared dependency.
  assert.equal(helperLoad.failed.length, 1);
  assert.equal(helperLoad.failed[0]?.entryPath, brokenCommand.entryPath);
  const manifestCompleteness = verdict.manifestCompleteness as {
    missingTarget: string[];
  };
  assert.deepEqual(manifestCompleteness.missingTarget, []);
});

test('a --profile vendored-node import can run its own vendored helpers with --help in a repo with no package.json (#3238 reproduction)', (t) => {
  const targetRoot = makeFixtureDir();
  // The reported bug's precondition: no ancestor of targetRoot (up to the
  // filesystem root) already carries a package.json that would mask the
  // fa49fb6c-era failure this test guards against.
  let ancestor = targetRoot;
  for (;;) {
    if (existsSync(join(ancestor, 'package.json'))) {
      t.skip(
        `an ancestor of the fixture tree (${ancestor}) already has a package.json`,
      );
      return;
    }
    const parent = dirname(ancestor);
    if (parent === ancestor) {
      break;
    }
    ancestor = parent;
  }

  const { status: importStatus } = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--profile',
    'vendored-node',
  ]);
  assert.equal(importStatus, 0);
  runCliBin(['--substitute', '--target', targetRoot, ...CLI_OVERRIDE_FLAGS]);
  assert.equal(existsSync(join(targetRoot, 'package.json')), false);

  for (const args of [
    ['scripts/advisory-wait-state.mjs', '--help'],
    ['scripts/pre-merge-readiness.mjs', '--help'],
    ['scripts/helper-runtime-manifest.mjs', '--profile', 'vendored-node'],
  ]) {
    const [entryPath, ...rest] = args;
    const result = execFileSync(process.execPath, [entryPath, ...rest], {
      cwd: targetRoot,
      encoding: 'utf8',
    });
    assert.ok(
      result.trim() !== '',
      `expected non-empty stdout from ${entryPath}`,
    );
  }
});

test('bin/idd-onboard.mjs --verify exits 2 on an unknown --profile value', () => {
  const targetRoot = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--verify',
        '--source',
        REPO_ROOT,
        '--target',
        targetRoot,
        '--profile',
        'not-a-real-profile',
        '--allow-root',
        tmpdir(),
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /unknown --profile/);
  }
});

test('bin/idd-onboard.mjs exits 2 when --verify is combined with --import or --substitute', () => {
  const targetRoot = makeFixtureDir();
  const combos = [
    ['--verify', '--import', '--source', REPO_ROOT, '--target', targetRoot],
    ['--verify', '--substitute', '--target', targetRoot],
  ];
  for (const args of combos) {
    try {
      execFileSync(process.execPath, [BIN_PATH, ...args], {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      assert.fail(`expected a non-zero exit for ${args.join(' ')}`);
    } catch (error) {
      const failed = error as { status?: number; stderr?: string };
      assert.equal(failed.status, 2);
      assert.match(String(failed.stderr), /mutually exclusive/);
    }
  }
});

test('bin/idd-onboard.mjs --verify exits 2 when combined with --force or --dry-run', () => {
  const targetRoot = makeFixtureDir();
  for (const foreignFlag of ['--force', '--dry-run']) {
    try {
      execFileSync(
        process.execPath,
        [
          BIN_PATH,
          '--verify',
          '--source',
          REPO_ROOT,
          '--target',
          targetRoot,
          foreignFlag,
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      assert.fail(`expected a non-zero exit for ${foreignFlag}`);
    } catch (error) {
      const failed = error as { status?: number; stderr?: string };
      assert.equal(failed.status, 2);
      assert.match(String(failed.stderr), /does not accept flag\(s\)/);
      assert.match(String(failed.stderr), new RegExp(`\\${foreignFlag}`));
    }
  }
});

test('bin/idd-onboard.mjs --verify accepts --hold and stays exit 0 when the held file is not a schema drift', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  const { status, verdict } = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--hold',
    '.cspell.config.yml',
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.blocking, false);
  const heldSchemaDrift = verdict.heldSchemaDrift as {
    findings: unknown[];
    warning: string | null;
  };
  assert.deepEqual(heldSchemaDrift.findings, []);
  assert.equal(heldSchemaDrift.warning, null);
});

test('bin/idd-onboard.mjs --verify excludes an absent held manifest entry from blocking completeness', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  rmSync(join(targetRoot, '.cspell.config.yml'));

  const held = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--hold',
    '.cspell.config.yml',
  ]);
  assert.equal(held.status, 0, JSON.stringify(held.verdict));
  assert.equal(held.verdict.blocking, false);
  const heldCompleteness = held.verdict.manifestCompleteness as {
    missingTarget: string[];
  };
  assert.deepEqual(heldCompleteness.missingTarget, []);

  const notHeld = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(notHeld.status, 1, JSON.stringify(notHeld.verdict));
  assert.equal(notHeld.verdict.blocking, true);
  const notHeldCompleteness = notHeld.verdict.manifestCompleteness as {
    missingTarget: string[];
  };
  assert.deepEqual(notHeldCompleteness.missingTarget, ['.cspell.config.yml']);
});

test('bin/idd-onboard.mjs --verify exits 2 for an unknown --hold path', () => {
  const targetRoot = makeFixtureDir();
  importAndSubstitute(targetRoot);
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--verify',
        '--source',
        REPO_ROOT,
        '--target',
        targetRoot,
        '--allow-root',
        tmpdir(),
        '--hold',
        'schemas/not-in-the-manifest.json',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /unknown --hold path/);
  }
});

test('bin/idd-onboard.mjs --help documents --verify and lists --profile values sourced from PROFILE_NAMES', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /--verify/);
  assert.match(help, /manifestCompleteness/);
  assert.match(help, /placeholderResidue/);
  assert.match(help, /staleImportSignal/);
  assert.match(help, /packagePinWarning/);
  assert.match(help, /heldSchemaDrift/);
  assert.match(help, /--target-base-ref/);
});

test('bin/idd-onboard.mjs --help documents that --verify --hold excludes held paths from completeness', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(
    help,
    /--hold <target-path>[\s\S]*?Held target paths are excluded from the\s+manifest-completeness missing-target\s+check/,
  );
  assert.doesNotMatch(help, /Completeness still requires the file/);
});

// ---------------------------------------------------------------------------
// --hear (#2281)
// ---------------------------------------------------------------------------

/** A target tree with the evidence deriveInstallDepsCommand / a git remote need. */
function writeHearFixture(root: string): void {
  execFileSync('git', ['init', '--initial-branch=main', root], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    [
      '-C',
      root,
      'remote',
      'add',
      'origin',
      'git@github.com:trusted-user-a/hear-fixture.git',
    ],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  writeFileSync(
    join(root, 'package.json'),
    '{"packageManager":"pnpm@9.0.0"}\n',
  );
  writeFileSync(join(root, 'pnpm-lock.yaml'), '');
}

interface HearStepZeroEvidence {
  ghCli: {
    available: boolean;
    version: string | null;
    hostAuthenticated: boolean | null;
  };
  gitRemoteHost: string | null;
}

/** One valid, complete answers map: documented default per option-bearing item, a fixture value otherwise. */
function buildValidHearAnswers(): Record<string, string> {
  const catalog = loadOnboardingHearingCatalog();
  const answers: Record<string, string> = {};
  for (const item of catalog.items) {
    if (item.kind === 'check') {
      continue;
    }
    const documentedDefault = item.options?.find(
      (option) => option.isDefault,
    )?.value;
    answers[item.id] = documentedDefault ?? `fixture-${item.id}`;
  }
  return answers;
}

test('bin/idd-onboard.mjs --hear --propose lists every catalog item id, derives PROJECT_MARKER_PREFIX and the install-deps candidate, and reports helper-runtime evidence', () => {
  const root = makeFixtureDir();
  writeHearFixture(root);
  // `--propose` gathers evidence through `gh` (the fixture `gh` here); run from
  // the fixture so it does not read this repository's own load-control config
  // (#3702).
  const callsBefore = fixtureGh.calls().length;
  const { status, verdict } = runCliBin(
    ['--hear', '--propose', '--target', root],
    { cwd: root },
  );
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'propose');
  const catalog = loadOnboardingHearingCatalog();
  const items = verdict.items as {
    id: string;
    derived: string | null;
  }[];
  assert.deepEqual(
    items.map((item) => item.id).sort(),
    catalog.items.map((item) => item.id).sort(),
  );
  const byId = new Map(items.map((item) => [item.id, item]));
  assert.equal(byId.get('PROJECT_MARKER_PREFIX')?.derived, 'hear-fixture');
  assert.equal(byId.get('INSTALL_DEPS_COMMAND')?.derived, 'pnpm install');
  assert.equal(byId.get('development-branch')?.derived, 'main');
  const stepZero = verdict.stepZeroEvidence as HearStepZeroEvidence;
  assert.equal(stepZero.gitRemoteHost, 'github.com');
  assert.equal(stepZero.ghCli.available, true);
  assert.equal(stepZero.ghCli.hostAuthenticated, true);
  // The fixture ignores `--hostname` when matching, so pin the raw argv: the
  // login-state read must target the remote's host.
  assert.ok(
    fixtureGh
      .calls()
      .slice(callsBefore)
      .some((call) => call.join(' ') === 'auth status --hostname github.com'),
  );
  if (process.platform !== 'win32') {
    // A flag-shaped first argument never reaches the Windows preload (Node
    // handles `--version` itself), so only the POSIX stub serves this line.
    assert.equal(stepZero.ghCli.version, GH_VERSION);
  }
  assert.ok(verdict.helperRuntimeEvidence);
  assert.equal(
    (verdict.helperRuntimeEvidence as { detectedPackageManager: string })
      .detectedPackageManager,
    'pnpm',
  );
  assert.ok(verdict.stepZeroEvidence);
});

test('bin/idd-onboard.mjs --hear --propose reports a signed-out host from the served gh answer', () => {
  const root = makeFixtureDir();
  writeHearFixture(root);
  const { status, verdict } = withHearGhResponses(
    [
      HEAR_GH_RESPONSES[0] as FixtureGhRule,
      { args: ['auth', 'status'], status: 1 },
      HEAR_GH_RESPONSES[2] as FixtureGhRule,
    ],
    () => runCliBin(['--hear', '--propose', '--target', root], { cwd: root }),
  );
  assert.equal(status, 0);
  const { ghCli } = verdict.stepZeroEvidence as HearStepZeroEvidence;
  assert.equal(ghCli.available, true);
  assert.equal(ghCli.hostAuthenticated, false);
});

// A failing `gh --version` (the fixture answers it with exit 1) is "unavailable",
// and the login-state read is then skipped even though the host is known. A
// flag-shaped first argument never reaches the Windows preload, so this runs
// off win32 only.
test('bin/idd-onboard.mjs --hear --propose reports gh as unavailable, and skips the login-state read, when gh --version fails', {
  skip: process.platform === 'win32',
}, () => {
  const root = makeFixtureDir();
  writeHearFixture(root);
  const { status, verdict } = withHearGhResponses(
    [
      { args: ['--version'], status: 1, stderr: 'gh: broken install\n' },
      // Would report `true` if the evidence still asked after `--version` failed.
      { args: ['auth', 'status'] },
      HEAR_GH_RESPONSES[2] as FixtureGhRule,
    ],
    () => runCliBin(['--hear', '--propose', '--target', root], { cwd: root }),
  );
  assert.equal(status, 0);
  const stepZero = verdict.stepZeroEvidence as HearStepZeroEvidence;
  assert.equal(stepZero.gitRemoteHost, 'github.com');
  assert.deepEqual(stepZero.ghCli, {
    available: false,
    version: null,
    hostAuthenticated: null,
  });
});

test('bin/idd-onboard.mjs --hear --propose reports gh as unavailable when no gh is on PATH', () => {
  const root = makeFixtureDir();
  writeHearFixture(root);
  // An empty directory as the only PATH entry keeps the missing-CLI fixture
  // from resolving any executable. The guard blocks the probe before
  // dispatch; its separate ledger makes this child process fail even though
  // onboarding still returns the unavailable-CLI evidence.
  const emptyBin = makeFixtureDir();
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() !== 'PATH') {
      env[key] = value;
    }
  }
  env.PATH = emptyBin;
  const ledgerPath = join(root, 'gh-attempts.jsonl');
  env.IDD_TEST_GH_GUARD_LEDGER = ledgerPath;
  env.IDD_TEST_GH_GUARD_SELF_CHECK = '1';
  const { status, verdict } = runCliBin(
    ['--hear', '--propose', '--target', root],
    { cwd: root, env },
  );
  assert.equal(status, 1);
  const { ghCli } = verdict.stepZeroEvidence as HearStepZeroEvidence;
  assert.deepEqual(ghCli, {
    available: false,
    version: null,
    hostAuthenticated: null,
  });
  const [attempt] = readFileSync(ledgerPath, 'utf8')
    .trim()
    .split(/\r?\n/u)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(attempt?.api, 'execFileSync');
  assert.equal(attempt?.executable, 'gh');
  assert.deepEqual(attempt?.args, ['--version']);
});

test('bin/idd-onboard.mjs --hear --apply confirms a complete, valid answers map into a schema-valid transcript', () => {
  const root = makeFixtureDir();
  const answersPath = join(root, 'answers.json');
  writeFileSync(answersPath, JSON.stringify(buildValidHearAnswers()));
  const { status, verdict } = runCliBin([
    '--hear',
    '--apply',
    '--answers',
    answersPath,
  ]);
  assert.equal(status, 0);
  // The success output IS the transcript document -- no wrapper --
  // matching the interactive --hear wizard's own output.
  const transcript = verdict as unknown as {
    answers: { id: string; value: string }[];
  };
  const schema = loadJson('schemas/onboarding-hearing-transcript.schema.json');
  assert.deepEqual(validate(transcript, schema), []);
  const catalog = loadOnboardingHearingCatalog();
  const answerableIds = catalog.items
    .filter((item) => item.kind !== 'check')
    .map((item) => item.id)
    .sort();
  assert.deepEqual(
    transcript.answers.map((answer) => answer.id).sort(),
    answerableIds,
  );
});

test('bin/idd-onboard.mjs --hear --apply exits 1 and names a missing answerable id, writing nothing', () => {
  const root = makeFixtureDir();
  const answers = buildValidHearAnswers();
  delete answers['merge-policy'];
  const answersPath = join(root, 'answers.json');
  writeFileSync(answersPath, JSON.stringify(answers));
  const { status, verdict } = runCliBin([
    '--hear',
    '--apply',
    '--answers',
    answersPath,
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.valid, false);
  assert.ok((verdict.unresolved as string[]).includes('merge-policy'));
});

test('bin/idd-onboard.mjs --hear --apply exits 1 on an unknown answer key', () => {
  const root = makeFixtureDir();
  const answers = buildValidHearAnswers();
  answers['not-a-real-catalog-id'] = 'x';
  const answersPath = join(root, 'answers.json');
  writeFileSync(answersPath, JSON.stringify(answers));
  const { status, verdict } = runCliBin([
    '--hear',
    '--apply',
    '--answers',
    answersPath,
  ]);
  assert.equal(status, 1);
  assert.ok((verdict.unresolved as string[]).includes('not-a-real-catalog-id'));
});

test('bin/idd-onboard.mjs --hear --apply exits 1 when a value is outside the item enum', () => {
  const root = makeFixtureDir();
  const answers = buildValidHearAnswers();
  answers['merge-policy'] = 'not-a-real-option';
  const answersPath = join(root, 'answers.json');
  writeFileSync(answersPath, JSON.stringify(answers));
  const { status, verdict } = runCliBin([
    '--hear',
    '--apply',
    '--answers',
    answersPath,
  ]);
  assert.equal(status, 1);
  assert.ok((verdict.unresolved as string[]).includes('merge-policy'));
});

test('bin/idd-onboard.mjs --hear --apply trims a whitespace-only answer, same as the TTY wizard, so it fails validation rather than passing as a real value', () => {
  const root = makeFixtureDir();
  const answers = buildValidHearAnswers();
  answers.TRUSTED_MARKER_ACTOR = '   ';
  const answersPath = join(root, 'answers.json');
  writeFileSync(answersPath, JSON.stringify(answers));
  const { status, verdict } = runCliBin([
    '--hear',
    '--apply',
    '--answers',
    answersPath,
  ]);
  assert.equal(status, 1);
  assert.ok((verdict.unresolved as string[]).includes('TRUSTED_MARKER_ACTOR'));
});

test("bin/idd-onboard.mjs --hear rejects import/substitute-only flags (--source, --force, --profile, a placeholder override), matching the other stages' own foreign-flag guards", () => {
  const root = makeFixtureDir();
  for (const foreignArgs of [
    ['--source', root],
    ['--force'],
    ['--profile', 'package-manager'],
    ['--repo-name', 'x'],
  ]) {
    try {
      execFileSync(
        process.execPath,
        [BIN_PATH, '--hear', '--propose', '--target', root, ...foreignArgs],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      assert.fail(`expected a non-zero exit for --hear + ${foreignArgs[0]}`);
    } catch (error) {
      const failed = error as { status?: number; stderr?: string };
      assert.equal(failed.status, 2);
      assert.match(String(failed.stderr), /does not accept/);
    }
  }
});

test('legacy onboarding stages reject distribution-only options before execution', () => {
  const root = makeFixtureDir();
  const stages = [
    { mode: '--import', extra: ['--source', root] },
    { mode: '--verify', extra: [] },
    { mode: '--substitute', extra: [] },
    { mode: '--hear', extra: [] },
    { mode: '--record-policy', extra: [] },
  ];
  const distributionOptions: [string, string][] = [
    ['--session-id', 'unexpected-session'],
    ['--source-commit', 'a'.repeat(40)],
    ['--helper-argv-json', '[]'],
  ];

  for (const { mode, extra } of stages) {
    for (const [flag, value] of distributionOptions) {
      let failure: { status?: number; stderr?: string } | undefined;
      try {
        execFileSync(
          process.execPath,
          [
            BIN_PATH,
            mode,
            '--target',
            root,
            ...extra,
            flag,
            value,
            '--allow-root',
            tmpdir(),
          ],
          { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
        );
      } catch (error) {
        failure = error as { status?: number; stderr?: string };
      }
      assert.ok(failure, `${mode} unexpectedly accepted ${flag}`);
      assert.equal(failure.status, 2, `${mode} + ${flag}`);
      assert.match(String(failure.stderr), /does not accept/u);
      assert.ok(String(failure.stderr).includes(flag));
      if (mode === '--substitute') {
        assert.match(String(failure.stderr), /distribution-only flag/u);
      }
    }
  }
});

test('bin/idd-onboard.mjs rejects --hear-only flags (--propose, --apply, --answers) when --hear is not selected', () => {
  const root = makeFixtureDir();
  for (const [stage, extra] of [
    ['--substitute', ['--propose']],
    ['--import', ['--apply']],
    ['--verify', ['--answers', 'answers.json']],
  ] as const) {
    try {
      execFileSync(
        process.execPath,
        [BIN_PATH, stage, '--target', root, ...extra],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      assert.fail(`expected a non-zero exit for ${stage} + ${extra[0]}`);
    } catch (error) {
      const failed = error as { status?: number; stderr?: string };
      assert.equal(failed.status, 2);
      assert.match(String(failed.stderr), /does not accept/);
    }
  }
});

test('bin/idd-onboard.mjs --hear exits 2 in a non-TTY context, without --propose or --apply', () => {
  const root = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [BIN_PATH, '--hear', '--target', root, '--allow-root', tmpdir()],
      {
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /interactive TTY/);
  }
});

test('bin/idd-onboard.mjs exits 2 when --hear is combined with --import, --substitute, or --verify', () => {
  for (const other of ['--import', '--substitute', '--verify']) {
    try {
      execFileSync(
        process.execPath,
        [BIN_PATH, '--hear', '--propose', other, '--target', makeFixtureDir()],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
      );
      assert.fail(`expected a non-zero exit for --hear + ${other}`);
    } catch (error) {
      const failed = error as { status?: number; stderr?: string };
      assert.equal(failed.status, 2);
      assert.match(String(failed.stderr), /mutually exclusive/);
    }
  }
});

test('bin/idd-onboard.mjs exits 2 when --hear is combined with --hold', () => {
  try {
    execFileSync(
      process.execPath,
      [
        BIN_PATH,
        '--hear',
        '--propose',
        '--target',
        makeFixtureDir(),
        '--hold',
        '.cspell.config.yml',
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(String(failed.stderr), /does not accept flag\(s\)/);
    assert.match(String(failed.stderr), /--hold/);
  }
});

test('bin/idd-onboard.mjs --help documents --hear, --propose, --apply, and --answers', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /--hear/);
  assert.match(help, /--propose/);
  assert.match(help, /--apply/);
  assert.match(help, /--answers/);
});

test('runHearWizard rejects a non-TTY context with HEAR_NON_TTY_ERROR', async () => {
  const root = makeFixtureDir();
  const catalog = loadOnboardingHearingCatalog();
  await assert.rejects(
    runHearWizard(catalog, root, { isTTY: false }),
    new RegExp(HEAR_NON_TTY_ERROR.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')),
  );
});

// #3346 review finding ("Close wizard prompt on all failure paths"):
// pre-migration, this CLI's main() called process.exit(2) on any error,
// tearing the whole process (and its readline interface) down
// unconditionally. Post-migration, main() only returns an error outcome,
// so a throw from a step after the first prompt -- but before the
// wizard's own inline ask.close?.() calls -- used to leave that readline
// interface open, which would hang a real CLI invocation reading from a
// TTY. Assert the prompt is always closed, even on this early-throw path.
test('runHearWizard closes the prompt even when a prompt call itself rejects', async () => {
  const root = makeFixtureDir();
  writeHearFixture(root);
  const catalog = loadOnboardingHearingCatalog();
  let closed = false;
  const prompt: PromptFn = async (_question: string) => {
    throw new Error('stdin boom');
  };
  prompt.close = () => {
    closed = true;
  };
  await assert.rejects(
    runHearWizard(catalog, root, { isTTY: true, prompt }),
    /stdin boom/,
  );
  assert.equal(
    closed,
    true,
    'ask.close should run even when a prompt call rejects',
  );
});

test('runHearWizard shows each explanation, confirms the shown default on empty input, and produces a schema-valid transcript', async () => {
  const root = makeFixtureDir();
  writeHearFixture(root);
  const catalog = loadOnboardingHearingCatalog();
  const noDefaultAnswers: Record<string, string> = {
    TRUSTED_MARKER_ACTOR: 'trusted-user-a',
    'credential-scope': 'repository-scoped-pat',
  };
  const seenQuestions: string[] = [];
  const prompt: PromptFn = async (question: string) => {
    seenQuestions.push(question);
    // A shown "[default]" suffix confirms via empty input; an item with
    // no default (no derivation and no documented default -- currently
    // TRUSTED_MARKER_ACTOR and credential-scope, plus the three command
    // placeholders when this fixture's package.json declares no
    // lint/build/test scripts) needs an explicit fallback so this mock
    // always terminates within runHearWizard's bounded retry.
    const hasShownDefault = / \[/.test(question);
    if (hasShownDefault) {
      return '';
    }
    const id = question.split(/ \[|: /)[0] ?? '';
    return noDefaultAnswers[id] ?? `fixture-${id}`;
  };
  const stdoutChunks: string[] = [];
  const originalStdoutWrite = process.stdout.write;
  process.stdout.write = ((chunk: string) => {
    stdoutChunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  let answers: Awaited<ReturnType<typeof runHearWizard>>;
  try {
    answers = await runHearWizard(catalog, root, { isTTY: true, prompt });
  } finally {
    process.stdout.write = originalStdoutWrite;
  }
  const answerableIds = catalog.items
    .filter((item) => item.kind !== 'check')
    .map((item) => item.id)
    .sort();
  assert.deepEqual(answers.map((answer) => answer.id).sort(), answerableIds);
  assert.equal(seenQuestions.length, answerableIds.length);
  // Every answerable item's explanation (not just its terse prompt) was
  // actually printed to stdout, not merely relied on inside the mock.
  const mergePolicyItem = catalog.items.find(
    (item) => item.id === 'merge-policy',
  );
  assert.ok(mergePolicyItem);
  assert.ok(
    stdoutChunks.some((chunk) => chunk.includes(mergePolicyItem.explanation)),
    'expected the merge-policy explanation to be printed to stdout',
  );
  // merge-policy has no derivation hook, so empty input confirms its
  // documented default.
  assert.equal(
    answers.find((answer) => answer.id === 'merge-policy')?.value,
    'human_merge',
  );
  // PROJECT_MARKER_PREFIX has no documented default but does derive from
  // the fixture's git remote, so empty input confirms that instead.
  assert.equal(
    answers.find((answer) => answer.id === 'PROJECT_MARKER_PREFIX')?.value,
    'hear-fixture',
  );
  const transcript = {
    version: '1.0.0',
    confirmedAt: new Date().toISOString(),
    answers,
  };
  const schema = loadJson('schemas/onboarding-hearing-transcript.schema.json');
  assert.deepEqual(validate(transcript, schema), []);
});

// ---------------------------------------------------------------------------
// #2271: developmentBranch onboarding hearing item
// ---------------------------------------------------------------------------

test('deriveDevelopmentBranchCandidate returns the injected default-branch reader value, or null when undetermined', () => {
  assert.equal(
    deriveDevelopmentBranchCandidate('/unused', {
      readDefaultBranch: () => 'develop',
    }),
    'develop',
  );
  assert.equal(
    deriveDevelopmentBranchCandidate('/unused', {
      readDefaultBranch: () => null,
    }),
    null,
  );
  // No injected reader and no origin remote for this bogus path: falls back
  // to the real readGithubDefaultBranch, which fails closed to null before
  // it reaches `gh`, rather than throwing.
  assert.equal(
    deriveDevelopmentBranchCandidate(
      join(tmpdir(), 'idd-onboard-nonexistent-path'),
    ),
    null,
  );
});

test('deriveDevelopmentBranchCandidate reads the served default branch for the origin remote and fails closed when the read does not answer', () => {
  const root = makeFixtureDir();
  writeHearFixture(root);
  assert.equal(deriveDevelopmentBranchCandidate(root), 'main');
  // A failing read, an unparsable answer and an empty branch name are all
  // "undetermined", never a guessed branch.
  for (const answer of [
    { status: 1, stderr: 'HTTP 404: Not Found\n' },
    { stdout: 'not json' },
    { stdout: '{"defaultBranchRef":{"name":""}}' },
  ]) {
    const candidate = withHearGhResponses(
      [{ args: HEAR_REPO_VIEW_ARGS, ...answer }],
      () => deriveDevelopmentBranchCandidate(root),
    );
    assert.equal(candidate, null, JSON.stringify(answer));
  }
});

/** A git repo with a local `origin` remote whose only branch is `main`. */
function makeGitRemoteFixture(): { root: string; remoteRoot: string } {
  const remoteRoot = trackedMkdtemp('idd-onboard-remote-');
  execFileSync('git', ['init', '--initial-branch=main', remoteRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', remoteRoot, 'config', 'user.email', 'fixture@example.com'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  execFileSync('git', ['-C', remoteRoot, 'config', 'user.name', 'Fixture'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  writeFileSync(join(remoteRoot, 'README.md'), '# fixture\n');
  execFileSync('git', ['-C', remoteRoot, 'add', 'README.md'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', remoteRoot, 'commit', '--no-gpg-sign', '-m', 'fixture'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  const root = makeFixtureDir();
  execFileSync('git', ['init', '--initial-branch=main', root], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remoteRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  return { root, remoteRoot };
}

test('checkGitRemoteBranchExists is true for a branch present on origin, false otherwise -- purely local, no credentials', () => {
  const { root } = makeGitRemoteFixture();
  assert.equal(checkGitRemoteBranchExists(root, 'main'), true);
  assert.equal(checkGitRemoteBranchExists(root, 'no-such-branch'), false);
});

test("runHearWizard offers the injected default-branch candidate as development-branch's effective default", async () => {
  const root = makeFixtureDir();
  writeHearFixture(root);
  const catalog = loadOnboardingHearingCatalog();
  const prompt: PromptFn = async (question: string) => {
    if (question.startsWith('development-branch')) {
      // Confirm the shown default via empty input, same convention as the
      // broader wizard test above.
      assert.match(question, /\[develop\]/);
      return '';
    }
    const hasShownDefault = / \[/.test(question);
    if (hasShownDefault) {
      return '';
    }
    const id = question.split(/ \[|: /)[0] ?? '';
    return id === 'TRUSTED_MARKER_ACTOR'
      ? 'trusted-user-a'
      : id === 'credential-scope'
        ? 'repository-scoped-pat'
        : `fixture-${id}`;
  };
  const answers = await runHearWizard(catalog, root, {
    isTTY: true,
    prompt,
    readers: { readDefaultBranch: () => 'develop' },
  });
  assert.equal(
    answers.find((answer) => answer.id === 'development-branch')?.value,
    'develop',
  );
});

test('bin/idd-onboard.mjs --record-policy exits 1 and writes nothing when developmentBranch names a branch absent from origin (#2271)', () => {
  const { root } = makeGitRemoteFixture();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    [
      '{',
      '  "markerPrefix": "{{PROJECT_MARKER_PREFIX}}",',
      '  "trustedMarkerActors": ["{{TRUSTED_MARKER_ACTOR}}"],',
      '  "commands": {',
      '    "install-deps": "{{INSTALL_DEPS_COMMAND}}",',
      '    "fix-validate": "{{FIX_VALIDATE_COMMANDS}}",',
      '    "pre-push-validate": "{{PRE_PUSH_VALIDATE_COMMANDS}}",',
      '    "post-fix-validate": "{{POST_FIX_VALIDATE_COMMANDS}}"',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  const answers = buildValidHearAnswers();
  answers['development-branch'] = 'no-such-branch';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { status, verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.valid, false);
  assert.ok(
    (verdict.unresolved as string[]).some((message) =>
      message.includes('no-such-branch'),
    ),
  );
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal('developmentBranch' in config, false);
});

test('bin/idd-onboard.mjs --record-policy exits 1 on a malformed developmentBranch before ever checking the remote (#2271 review)', () => {
  const { root } = makeGitRemoteFixture();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    [
      '{',
      '  "markerPrefix": "{{PROJECT_MARKER_PREFIX}}",',
      '  "trustedMarkerActors": ["{{TRUSTED_MARKER_ACTOR}}"],',
      '  "commands": {',
      '    "install-deps": "{{INSTALL_DEPS_COMMAND}}",',
      '    "fix-validate": "{{FIX_VALIDATE_COMMANDS}}",',
      '    "pre-push-validate": "{{PRE_PUSH_VALIDATE_COMMANDS}}",',
      '    "post-fix-validate": "{{POST_FIX_VALIDATE_COMMANDS}}"',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  // Non-empty (passes --hear --apply's generic non-empty check) but
  // contains whitespace, so only inspectDevelopmentBranch's stricter
  // shape check rejects it -- a hand-edited-transcript scenario.
  const answers = buildValidHearAnswers();
  answers['development-branch'] = 'my branch';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { status, verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.valid, false);
  assert.ok(
    (verdict.unresolved as string[]).some(
      (message) =>
        message.includes('development-branch') &&
        message.includes('letters, digits') &&
        !message.includes('not found on the configured origin remote'),
    ),
    `expected a shape-validation message, got: ${JSON.stringify(verdict.unresolved)}`,
  );
});

test('runRecordPolicyCli uses the injected readRemoteBranchExists reader instead of a real git ls-remote (#2271 review)', () => {
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    '{"markerPrefix":"m","trustedMarkerActors":[],"commands":{"install-deps":"x","fix-validate":"x","pre-push-validate":"x","post-fix-validate":"x"}}\n',
  );
  const answers = buildValidHearAnswers();
  answers['development-branch'] = 'develop';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  let calledWith: [string, string] | null = null;
  const originalExit = process.exit;
  const originalWrite = process.stdout.write;
  const chunks: string[] = [];
  process.stdout.write = ((chunk: string) => {
    chunks.push(String(chunk));
    return true;
  }) as typeof process.stdout.write;
  process.exit = ((code?: number) => {
    throw new Error(`process.exit(${code})`);
  }) as typeof process.exit;
  try {
    runRecordPolicyCli(
      {
        substitute: false,
        importMode: false,
        verify: false,
        hear: false,
        recordPolicy: true,
        issueMediated: false,
        propose: false,
        apply: true,
        answers: undefined,
        fromTranscript: undefined,
        transcript: transcriptPath,
        writePolicyDoc: undefined,
        source: undefined,
        target: root,
        dryRun: false,
        force: false,
        profile: undefined,
        hold: [],
        targetBaseRef: undefined,
        overrides: {},
        help: false,
        allowRoots: [tmpdir()],
        installUserGlobal: false,
        uninstall: false,
        harness: undefined,
        givenFlags: [],
      },
      {
        readRemoteBranchExists: (targetDir, branch) => {
          calledWith = [targetDir, branch];
          return true;
        },
      },
    );
  } catch (error) {
    assert.match(String(error), /process\.exit\(0\)/);
  } finally {
    process.exit = originalExit;
    process.stdout.write = originalWrite;
  }
  assert.deepEqual(calledWith, [root, 'develop']);
  const verdict = JSON.parse(chunks.join('')) as Record<string, unknown>;
  assert.equal(verdict.written, true);
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal(config.developmentBranch, 'develop');
});

test('importing idd-onboard.mts has no import-time side effect', async () => {
  const originalPath = process.env.PATH;
  process.env.PATH = '';
  try {
    await assert.doesNotReject(import('../src/scripts/idd-onboard.mts'));
  } finally {
    process.env.PATH = originalPath;
  }
});

// ---------------------------------------------------------------------------
// #1294: ONBOARDING.md "CLI-assisted onboarding" section drift guard
// ---------------------------------------------------------------------------
//
// The section documents idd-onboard as the automated alternative for Steps
// 2, 4, and 6. Two mechanical properties must hold so the doc cannot drift
// from the shipped CLI: every flag it mentions must actually exist in the
// CLI's own --help surface, and its description of what --import copies
// must anchor to the shared idd-template-core-files generated block
// (Step 2's own file list) rather than hand-copying a second file list.

const CLI_SECTION_HEADING = '## CLI-assisted onboarding';

/** Slice out the named section: from its heading up to the next `## `. */
function extractSection(doc: string, heading: string): string {
  const start = doc.indexOf(heading);
  assert.notEqual(start, -1, `ONBOARDING.md is missing heading: ${heading}`);
  const nextHeading = doc.indexOf('\n## ', start + heading.length);
  return nextHeading === -1 ? doc.slice(start) : doc.slice(start, nextHeading);
}

/** Every long-form `--flag` token in `text`, deduped, in first-seen order. */
function extractFlagTokens(text: string): string[] {
  return [...new Set(text.match(/--[a-z][a-z-]*/gu) ?? [])];
}

/**
 * Assert every flag token in `section` appears in `helpText`. Shared by the
 * real-section pass test and the seeded-mismatch fail test below so both
 * exercise the identical guard logic.
 */
function assertFlagsDocumentedInHelp(section: string, helpText: string): void {
  for (const flag of extractFlagTokens(section)) {
    assert.ok(
      helpText.includes(flag),
      `ONBOARDING.md's CLI-assisted onboarding section documents ${flag}, which idd-onboard --help does not list`,
    );
  }
}

/**
 * The stage-selector and shared-argument flags every mode of the section
 * discusses. Used as the "guard is not vacuous" sanity check below: rather
 * than an arbitrary flag-count threshold (which would make the guard fragile
 * to a legitimate future simplification of the section's prose), assert the
 * section still names the specific flags the guard exists to keep honest.
 */
const CLI_SECTION_CORE_FLAGS = [
  '--import',
  '--substitute',
  '--verify',
  '--hear',
  '--record-policy',
  '--source',
  '--target',
  '--profile',
  '--dry-run',
  '--force',
];

test('the ONBOARDING.md CLI-assisted onboarding section documents only flags idd-onboard --help actually lists', () => {
  const doc = readFileSync(ONBOARDING_DOC, 'utf8');
  const section = extractSection(doc, CLI_SECTION_HEADING);
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  // Sanity check: the section still names the core stage/argument flags it
  // exists to document, so this guard is not vacuously satisfied by an
  // empty or flag-free section.
  const documented = extractFlagTokens(section);
  for (const flag of CLI_SECTION_CORE_FLAGS) {
    assert.ok(
      documented.includes(flag),
      `expected the CLI-assisted onboarding section to document ${flag}`,
    );
  }
  assertFlagsDocumentedInHelp(section, help);
});

test('a seeded unknown flag in the CLI-assisted onboarding section is caught by the drift guard', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  const seededSection = `${CLI_SECTION_HEADING}\n\nRun \`idd-onboard --nonexistent-flag\`.\n`;
  assert.throws(
    () => assertFlagsDocumentedInHelp(seededSection, help),
    /--nonexistent-flag/,
    'a flag not in --help must fail the guard, proving it does not vacuously pass',
  );
});

// ---------------------------------------------------------------------------
// Documentation-lint compatibility (idd-skill#1860)
//
// A Tier A adopter-repository validation imported this template into a
// minimal repo with no pre-existing lint config and found real markdownlint
// findings (line length, table-column style, single-title, duplicate-heading)
// and cspell findings (unrecognized IDD/tooling vocabulary and upstream
// kurone-kito/idd-skill cross-references) against the imported files alone.
// The end-to-end test below exercises the real
// import -> substitute -> documented-lint-command path against this repo's
// own installed markdownlint-cli2/cspell binaries, so a future documentation
// change that reintroduces incompatible vocabulary or formatting fails here
// instead of on an adopter's first CI run.
//
// This repo's `lint.yml` CI job deliberately dogfoods a toolless bare-node
// adopter path -- it runs `node --test tests/*.test.mts` with NO
// package-manager install, so node_modules/.bin/* is absent there by
// design (dprint/cspell/markdownlint-cli2 run separately, once, in
// pnpm-boundary.yml). The end-to-end test below self-skips when the
// binaries it needs are not installed, instead of failing that lane.
// ---------------------------------------------------------------------------

// Resolve markdownlint-cli2/cspell by their own package.json `bin` entry and
// run them directly through `process.execPath`, rather than by
// `spawnSync('.../node_modules/.bin/markdownlint-cli2' | '.../cspell', ...)`.
// `MARKDOWNLINT_BIN`/`CSPELL_BIN` were always absolute paths, not bare
// commands relying on a PATH search -- but on native Windows,
// `node_modules/.bin/markdownlint-cli2` and `node_modules/.bin/cspell` are
// POSIX shell shims with no recognized Windows-executable extension, so
// Windows still can't launch that exact file. `shell: true` alone fixes
// it (verified: it makes `cmd.exe` apply its own `PATHEXT`-based extension
// dispatch to that same absolute path, finding `<name>.CMD`), but
// `spawnSync`/`execFileSync` without `shell: true` never invoke a shell at
// all, so no extension dispatch of any kind happens -- the same root cause
// #2569 fixed for tsc/biome in `src/scripts/build-ts.mts`'s
// `resolveBinScript`. Resolving the package's real JS entry point and
// running it through `process.execPath` sidesteps the shell (and its
// PATHEXT dispatch) entirely, so it behaves identically on every platform.
//
// Unlike `typescript`/`@biomejs/biome`, both `markdownlint-cli2` and
// `cspell` declare a package.json `exports` map with no `./package.json`
// subpath, so resolving that subpath through Node's own package resolver
// (`require.resolve`) throws `ERR_PACKAGE_PATH_NOT_EXPORTED` for either --
// this reads `node_modules/<packageName>/package.json` directly instead.
//
// Throws when `package.json` is present but has no matching `bin` entry,
// or when the `bin` entry points at a script that doesn't actually exist
// (a partial/corrupted install) -- either is an unexpected packaging/
// fixture problem, not a "not installed" state, so it should fail loudly
// here rather than let the caller silently treat it as a skip.
function resolveBinScript(packageName: string, binName: string): string {
  const packageJsonPath = join(
    REPO_ROOT,
    'node_modules',
    packageName,
    'package.json',
  );
  const { bin } = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
    bin?: string | Record<string, string>;
  };
  const relativePath = typeof bin === 'string' ? bin : bin?.[binName];
  if (relativePath === undefined) {
    throw new Error(
      `${packageName}: package.json has no "${binName}" bin entry`,
    );
  }
  const scriptPath = join(dirname(packageJsonPath), relativePath);
  if (!existsSync(scriptPath)) {
    throw new Error(
      `${packageName}: bin entry "${binName}" points at a missing file: ${scriptPath}`,
    );
  }
  return scriptPath;
}

// `resolveBinScript`, but returns `undefined` instead of throwing when
// `package.json` itself is absent -- the expected bare-node lane case (see
// the block comment above) where the package genuinely isn't installed.
function tryResolveBinScript(
  packageName: string,
  binName: string,
): string | undefined {
  const packageJsonPath = join(
    REPO_ROOT,
    'node_modules',
    packageName,
    'package.json',
  );
  return existsSync(packageJsonPath)
    ? resolveBinScript(packageName, binName)
    : undefined;
}

const MARKDOWNLINT_BIN = tryResolveBinScript(
  'markdownlint-cli2',
  'markdownlint-cli2',
);
const CSPELL_BIN = tryResolveBinScript('cspell', 'cspell');

test('a real import + substitute produces a doc tree that passes the documented markdownlint/cspell commands with full file coverage (idd-skill#1860)', (t) => {
  if (!MARKDOWNLINT_BIN || !CSPELL_BIN) {
    // Expected on the bare-node lane (lint.yml), which runs this suite with
    // no package-manager install by design -- see the block comment above.
    t.skip('markdownlint-cli2/cspell are not installed in this environment');
    return;
  }
  const targetRoot = makeFixtureDir();

  const imported = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(imported.status, 0, JSON.stringify(imported.verdict));
  assert.equal(imported.verdict.written, true);

  // The 3 doc-lint compatibility files must actually be part of what a
  // plain --import copies, not something this test seeds by hand.
  for (const compatibilityFile of [
    '.cspell.config.yml',
    '.markdownlint.yml',
    '.markdownlint-cli2.yaml',
  ]) {
    assert.ok(
      existsSync(join(targetRoot, compatibilityFile)),
      `expected --import to copy ${compatibilityFile}`,
    );
  }

  const substituted = runCliBin([
    '--substitute',
    '--target',
    targetRoot,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(substituted.status, 0, JSON.stringify(substituted.verdict));
  assert.equal(substituted.verdict.written, true);
  assert.deepEqual(substituted.verdict.residue, []);

  const markdownlintResult = spawnSync(
    process.execPath,
    [MARKDOWNLINT_BIN, '**/*.md'],
    {
      cwd: targetRoot,
      encoding: 'utf8',
    },
  );
  assert.equal(
    markdownlintResult.status,
    0,
    `markdownlint-cli2 findings against the imported docs:\n${markdownlintResult.stdout}${markdownlintResult.stderr}`,
  );

  const cspellResult = spawnSync(
    process.execPath,
    [CSPELL_BIN, 'lint', '**', '--no-progress'],
    {
      cwd: targetRoot,
      encoding: 'utf8',
    },
  );
  assert.equal(
    cspellResult.status,
    0,
    `cspell findings against the imported docs:\n${cspellResult.stdout}${cspellResult.stderr}`,
  );

  // Scope assertion, not just exit-0: cspell skips dot-directories by
  // default, so a config regression that silently drops
  // `enableGlobDot: true` would still exit 0 while quietly no longer
  // scanning .github/instructions/** -- assert real coverage instead of
  // trusting the exit code alone. cspell prints its summary line to
  // stderr, not stdout.
  //
  // Compare against the import plan's own entry count, not a Markdown-only
  // file count (idd-skill#1875 review): `cspell lint "**"` scans every
  // file type, not just `*.md`, so a Markdown-only count could still pass
  // this assertion even with .github/instructions/**'s Markdown files
  // silently never scanned, as long as enough non-Markdown files padded the
  // total. The import plan's entry count has no such gap -- it is exactly
  // the file count cspell should see if it examined everything --import
  // wrote.
  const cspellOutput = `${cspellResult.stdout}${cspellResult.stderr}`;
  const filesCheckedMatch = /Files checked:\s*(\d+)/u.exec(cspellOutput);
  assert.ok(
    filesCheckedMatch,
    `could not find a "Files checked" count in cspell output:\n${cspellOutput}`,
  );
  const filesChecked = Number(filesCheckedMatch[1]);
  const { plan } = imported.verdict;
  assert.ok(
    Array.isArray(plan),
    `expected imported.verdict.plan to be an array, got: ${JSON.stringify(plan)}`,
  );
  const importedFileCount = plan.length;
  assert.ok(
    filesChecked >= importedFileCount,
    `cspell only checked ${filesChecked} files, fewer than the ${importedFileCount} files --import wrote -- enableGlobDot may have regressed`,
  );
});

// #3291 acceptance criteria: a real --import followed by a real
// --substitute/--verify CLI run, with an adopter-owned file outside the
// imported manifest carrying a known onboarding token -- the issue's own
// reproduction shape (`src/greeting.mustache`).
test('bin/idd-onboard.mjs --substitute never rewrites an adopter file outside the imported manifest; --verify treats it as informational only (#3291)', () => {
  const targetRoot = makeFixtureDir();
  const imported = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(imported.status, 0, JSON.stringify(imported.verdict));
  assert.equal(imported.verdict.written, true);

  mkdirSync(join(targetRoot, 'src'), { recursive: true });
  const mustachePath = join(targetRoot, 'src', 'greeting.mustache');
  const mustacheContent = 'Hello from {{REPO_NAME}}!\n';
  writeFileSync(mustachePath, mustacheContent);

  const dryRun = runCliBin([
    '--substitute',
    '--dry-run',
    '--target',
    targetRoot,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(dryRun.status, 0, JSON.stringify(dryRun.verdict));
  const dryRunPlan = dryRun.verdict.plan as { file: string }[];
  assert.ok(
    dryRunPlan.every((entry) => entry.file !== 'src/greeting.mustache'),
    `expected no plan entry for src/greeting.mustache, got: ${JSON.stringify(dryRunPlan)}`,
  );
  const dryRunOutOfScope = dryRun.verdict.outOfScopeTokens as {
    file: string;
  }[];
  assert.ok(
    dryRunOutOfScope.some((entry) => entry.file === 'src/greeting.mustache'),
  );

  const applied = runCliBin([
    '--substitute',
    '--target',
    targetRoot,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(applied.status, 0, JSON.stringify(applied.verdict));
  assert.equal(applied.verdict.written, true);
  // Never rewritten -- byte-identical to what this test wrote above.
  assert.equal(readFileSync(mustachePath, 'utf8'), mustacheContent);

  const verified = runCliBin([
    '--verify',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(verified.status, 0, JSON.stringify(verified.verdict));
  assert.equal(verified.verdict.blocking, false);
  const verifyOutOfScope = (
    verified.verdict.placeholderResidue as {
      outOfScopeTokens: { file: string }[];
    }
  ).outOfScopeTokens;
  assert.ok(
    verifyOutOfScope.some((entry) => entry.file === 'src/greeting.mustache'),
  );
});

// ---------------------------------------------------------------------------
// --substitute --from-transcript / --record-policy (#2282)
// ---------------------------------------------------------------------------

/** Confirms a valid answers map into a transcript via the real --hear --apply CLI path. */
function confirmTranscript(
  root: string,
  answers: Record<string, string>,
): Record<string, unknown> {
  const answersPath = join(root, 'hear-answers.json');
  writeFileSync(answersPath, JSON.stringify(answers));
  const { status, verdict } = runCliBin([
    '--hear',
    '--apply',
    '--answers',
    answersPath,
  ]);
  assert.equal(
    status,
    0,
    `expected a valid transcript, got: ${JSON.stringify(verdict)}`,
  );
  return verdict;
}

test('bin/idd-onboard.mjs --substitute --from-transcript resolves placeholders from a confirmed transcript', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const answers = buildValidHearAnswers();
  for (const [key, value] of Object.entries(ALL_OVERRIDES)) {
    answers[key] = value;
  }
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { status, verdict } = runCliBin([
    '--substitute',
    '--from-transcript',
    transcriptPath,
    '--target',
    root,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.written, true);
  assert.deepEqual(verdict.residue, []);
  const values = verdict.values as Record<
    string,
    { value: string; source: string }
  >;
  assert.equal(values.REPO_NAME.value, ALL_OVERRIDES.REPO_NAME);
  assert.equal(values.REPO_NAME.source, 'flag');
  const config = readFileSync(
    join(root, '.github', 'idd', 'config.json'),
    'utf8',
  );
  assert.match(config, /"markerPrefix": "my-app"/);
});

test('bin/idd-onboard.mjs --substitute --from-transcript: an explicit placeholder flag still wins over the transcript', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const answers = buildValidHearAnswers();
  for (const [key, value] of Object.entries(ALL_OVERRIDES)) {
    answers[key] = value;
  }
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { status, verdict } = runCliBin([
    '--substitute',
    '--from-transcript',
    transcriptPath,
    '--target',
    root,
    '--repo-name',
    'explicit-wins',
  ]);
  assert.equal(status, 0);
  const values = verdict.values as Record<
    string,
    { value: string; source: string }
  >;
  assert.equal(values.REPO_NAME.value, 'explicit-wins');
  assert.equal(values.REPO_NAME.source, 'flag');
});

test('bin/idd-onboard.mjs --substitute --from-transcript exits 1, no writes, when the transcript omits a placeholder answer entirely', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const answers = buildValidHearAnswers();
  // Every OTHER placeholder gets a pattern-valid value so the only
  // remaining unresolved token after trimming is TRUSTED_MARKER_ACTOR
  // (which has no automatic derivation).
  for (const [key, value] of Object.entries(ALL_OVERRIDES)) {
    answers[key] = value;
  }
  const transcript = confirmTranscript(root, answers);
  const trimmed = {
    ...transcript,
    answers: (transcript.answers as { id: string; value: string }[]).filter(
      (answer) => answer.id !== 'TRUSTED_MARKER_ACTOR',
    ),
  };
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(trimmed));
  const before = snapshotTree(root);

  const { status, verdict } = runCliBin([
    '--substitute',
    '--from-transcript',
    transcriptPath,
    '--target',
    root,
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.written, false);
  assert.ok(
    (verdict.residue as unknown[]).length > 0 ||
      (verdict.unresolved as unknown[])?.includes('TRUSTED_MARKER_ACTOR'),
  );
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs --substitute --from-transcript exits 1 on a malformed transcript, without touching the tree', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify({ version: '1.0.0' }));
  const before = snapshotTree(root);

  const { status, verdict } = runCliBin([
    '--substitute',
    '--from-transcript',
    transcriptPath,
    '--target',
    root,
    ...CLI_OVERRIDE_FLAGS,
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.valid, false);
  assert.ok(Array.isArray(verdict.unresolved) && verdict.unresolved.length > 0);
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs --substitute rejects --record-policy-only flags (--transcript, --write-policy-doc)', () => {
  const root = makeFixtureDir();
  writeTemplateFixture(root);
  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--substitute',
      '--target',
      root,
      '--transcript',
      'x.json',
      ...CLI_OVERRIDE_FLAGS,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
});

test('bin/idd-onboard.mjs rejects --issue-mediated outside --record-policy', () => {
  const root = makeFixtureDir();
  const result = spawnSync(
    process.execPath,
    [BIN_PATH, '--substitute', '--target', root, '--issue-mediated'],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
});

/** A pristine, post-import config.json (unsubstituted placeholders, as --record-policy expects). */
/**
 * `buildValidHearAnswers()` synthesizes `fixture-development-branch` for
 * the `development-branch` item (no documented default). Kept in sync
 * with that helper by name, not by import, the same way the two already
 * cooperate through the fixed `fixture-${item.id}` convention.
 */
const RECORD_POLICY_FIXTURE_DEVELOPMENT_BRANCH = 'fixture-development-branch';

function writeRecordPolicyFixture(root: string): void {
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    [
      '{',
      '  "markerPrefix": "{{PROJECT_MARKER_PREFIX}}",',
      '  "trustedMarkerActors": ["{{TRUSTED_MARKER_ACTOR}}"],',
      '  "commands": {',
      '    "install-deps": "{{INSTALL_DEPS_COMMAND}}",',
      '    "fix-validate": "{{FIX_VALIDATE_COMMANDS}}",',
      '    "pre-push-validate": "{{PRE_PUSH_VALIDATE_COMMANDS}}",',
      '    "post-fix-validate": "{{POST_FIX_VALIDATE_COMMANDS}}"',
      '  }',
      '}',
      '',
    ].join('\n'),
  );
  // #2271: --record-policy verifies developmentBranch against the
  // configured remote via local `git ls-remote` (no GitHub CLI, no
  // network) -- give the fixture a real local `origin` carrying the
  // exact branch buildValidHearAnswers() answers with, so every existing
  // record-policy scenario below satisfies that gate the same way a real
  // onboarded repository would, without any credentials or egress.
  const remoteRoot = trackedMkdtemp('idd-onboard-remote-');
  execFileSync(
    'git',
    [
      'init',
      `--initial-branch=${RECORD_POLICY_FIXTURE_DEVELOPMENT_BRANCH}`,
      remoteRoot,
    ],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  execFileSync(
    'git',
    ['-C', remoteRoot, 'config', 'user.email', 'fixture@example.com'],
    {
      stdio: 'ignore',
      env: fixtureGitEnv(),
    },
  );
  execFileSync('git', ['-C', remoteRoot, 'config', 'user.name', 'Fixture'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  writeFileSync(join(remoteRoot, 'README.md'), '# fixture remote\n');
  execFileSync('git', ['-C', remoteRoot, 'add', 'README.md'], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync(
    'git',
    ['-C', remoteRoot, 'commit', '--no-gpg-sign', '-m', 'fixture'],
    { stdio: 'ignore', env: fixtureGitEnv() },
  );
  execFileSync('git', ['init', '--initial-branch=main', root], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
  execFileSync('git', ['-C', root, 'remote', 'add', 'origin', remoteRoot], {
    stdio: 'ignore',
    env: fixtureGitEnv(),
  });
}

test('bin/idd-onboard.mjs --record-policy dry-run prints the config patch and filled template, writing nothing', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const before = snapshotTree(root);

  const { status, verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'dry-run');
  assert.equal(verdict.written, false);
  const patch = verdict.configPatch as Record<string, unknown>;
  assert.equal(patch.mergePolicy, answers['merge-policy']);
  assert.match(verdict.policyDocument as string, /## IDD Policy Configuration/);
  assert.match(verdict.policyDocument as string, /### Merge Policy/);
  // Claim Timing / CI Wait Policy render as the template's own bulleted
  // sub-fields, not one flattened line, when the catalog's meta answer
  // is the distributed-defaults choice (#2282 review follow-up).
  assert.match(
    verdict.policyDocument as string,
    /### Claim Timing\n\n- \*\*claim-stale-age\*\*: 24 h \(distributed default\)\n- \*\*claim-heartbeat-interval\*\*: 12 h \(distributed default\)/,
  );
  // The two fixed CI Wait Policy bullets are >80 columns even for the
  // shortest confirmed rerun-policy value (the fixed narrative text
  // alone already exceeds the width), so #3227's line-wrap always
  // splits each onto a wrapped, 2-space-indented continuation line.
  assert.match(
    verdict.policyDocument as string,
    /### CI Wait Policy\n\n- \*\*running timeout\*\*: `PT30M` \/ 30 min \(distributed default, not confirmed by\n {2}this hearing item\)\n- \*\*generation timeout\*\*: `PT10M` \/ 10 min \(distributed default, not confirmed\n {2}by this hearing item\)\n- \*\*rerun policy\*\*: `rerun-once`/,
  );
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs --record-policy --issue-mediated records the companion as not installed without changing the config patch', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  answers['issue-authoring-companion'] = 'installed';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const defaultRun = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
  ]);
  assert.equal(defaultRun.status, 0);
  assert.match(
    defaultRun.verdict.policyDocument as string,
    /### Issue-Authoring Companion\n\n\*\*Status\*\*: `installed`/,
  );

  const policyDocPath = join(root, 'policy-doc.md');
  const issueMediatedRun = runCliBin([
    '--record-policy',
    '--issue-mediated',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    policyDocPath,
  ]);
  assert.equal(issueMediatedRun.status, 0);
  assert.match(
    issueMediatedRun.verdict.policyDocument as string,
    /### Issue-Authoring Companion\n\n\*\*Status\*\*: `not installed`/,
  );
  const patch = issueMediatedRun.verdict.configPatch as Record<string, unknown>;
  assert.deepEqual(
    patch,
    defaultRun.verdict.configPatch as Record<string, unknown>,
  );
  assert.equal('issueAuthoringCompanion' in patch, false);
  assert.equal(
    issueMediatedRun.verdict.writtenPolicyDocPath,
    resolve(policyDocPath),
  );
  assert.match(
    readFileSync(policyDocPath, 'utf8'),
    /### Issue-Authoring Companion\n\n\*\*Status\*\*: `not installed`/,
  );
});

test('bin/idd-onboard.mjs --record-policy fills a Claim Timing override with the confirmed selection, not invented sub-values, and carries a confirmed CI Wait rerun policy into its bullet', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  answers['claim-timing'] = 'repository-override';
  answers['ci-wait-policy'] = 'hold';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
  ]);
  const doc = verdict.policyDocument as string;
  // This line is >80 columns even with the shortest confirmed override
  // selection (the fixed narrative text alone exceeds the width), so
  // #3227's line-wrap always splits it -- unlike the bulleted CI Wait
  // Policy lines below, this one is a plain paragraph with no list
  // marker, so the wrapped continuation line carries no indent.
  assert.match(
    doc,
    /### Claim Timing\n\n\*\*Selection\*\*: `repository-override` \(override values not captured by this\nhearing item -- record them manually\)/,
  );
  assert.doesNotMatch(doc, /claim-stale-age/);
  assert.match(
    doc,
    /### CI Wait Policy\n\n- \*\*running timeout\*\*[\s\S]*?\n- \*\*generation timeout\*\*[\s\S]*?\n- \*\*rerun policy\*\*: `hold`/,
  );
});

test('bin/idd-onboard.mjs --record-policy --apply merges only mapsToConfig fields into config.json', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  answers['merge-policy'] = 'fully_autonomous_merge';
  answers['review-policy'] = 'human-required';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { status, verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'apply');
  assert.equal(verdict.written, true);
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal(config.mergePolicy, 'fully_autonomous_merge');
  assert.equal(config.reviewPolicy, 'human-required');
  // The pristine placeholder fields survive untouched.
  assert.equal(config.markerPrefix, '{{PROJECT_MARKER_PREFIX}}');
});

test('bin/idd-onboard.mjs --record-policy --dry-run --apply does not write: --dry-run always wins', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const before = snapshotTree(root);

  const { status, verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--dry-run',
    '--apply',
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.mode, 'dry-run');
  assert.equal(verdict.written, false);
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs --record-policy leaves no helperRuntime key when the confirmed profile is instructions-only and none pre-existed', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  answers['helper-runtime-profile'] = 'instructions-only';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
  ]);
  const patch = verdict.configPatch as Record<string, unknown>;
  assert.equal(
    patch.helperRuntime,
    '(reset to distributed default: key removed)',
  );
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal('helperRuntime' in config, false);
});

test('bin/idd-onboard.mjs --record-policy removes a pre-existing non-default helperRuntime when the transcript reconfirms instructions-only (#2282 review follow-up)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const existing = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  existing.helperRuntime = { profile: 'package-manager' };
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    `${JSON.stringify(existing, null, 2)}\n`,
  );
  const answers = buildValidHearAnswers();
  answers['helper-runtime-profile'] = 'instructions-only';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
  ]);
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal('helperRuntime' in config, false);
});

test('bin/idd-onboard.mjs --record-policy writes helperRuntime.profile for a non-default confirmed profile, preserving sibling ciWait keys', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const existing = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  existing.ciWait = { runningTimeout: 'PT30M' };
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    `${JSON.stringify(existing, null, 2)}\n`,
  );
  const answers = buildValidHearAnswers();
  answers['helper-runtime-profile'] = 'package-manager';
  answers['ci-wait-policy'] = 'hold';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
  ]);
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.deepEqual(config.helperRuntime, { profile: 'package-manager' });
  assert.deepEqual(config.ciWait, {
    runningTimeout: 'PT30M',
    rerunPolicy: 'hold',
  });
});

test('bin/idd-onboard.mjs --record-policy writes skipIssueAuthorApprovalGate true only when the operator opted out', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  answers['issue-author-approval-gate'] = 'skip-gate';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
  ]);
  const patch = verdict.configPatch as Record<string, unknown>;
  assert.equal(patch.skipIssueAuthorApprovalGate, true);

  const root2 = makeFixtureDir();
  writeRecordPolicyFixture(root2);
  const answers2 = buildValidHearAnswers();
  answers2['issue-author-approval-gate'] = 'enabled-by-default';
  const transcript2 = confirmTranscript(root2, answers2);
  const transcriptPath2 = join(root2, 'transcript.json');
  writeFileSync(transcriptPath2, JSON.stringify(transcript2));
  const { verdict: verdict2 } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath2,
    '--target',
    root2,
    '--apply',
  ]);
  const patch2 = verdict2.configPatch as Record<string, unknown>;
  assert.equal(
    patch2.skipIssueAuthorApprovalGate,
    '(reset to distributed default: key removed)',
  );
});

test('bin/idd-onboard.mjs --record-policy removes a pre-existing skipIssueAuthorApprovalGate:true when the transcript reconfirms enabled-by-default (#2282 review follow-up)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const existing = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  existing.skipIssueAuthorApprovalGate = true;
  writeFileSync(
    join(root, '.github', 'idd', 'config.json'),
    `${JSON.stringify(existing, null, 2)}\n`,
  );
  const answers = buildValidHearAnswers();
  answers['issue-author-approval-gate'] = 'enabled-by-default';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
  ]);
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal('skipIssueAuthorApprovalGate' in config, false);
});

test('bin/idd-onboard.mjs --record-policy never turns a docs-only or meta-choice answer into a config key', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  answers['claim-timing'] = 'repository-override';
  answers['idd-label-names'] = 'custom-taxonomy';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
  ]);
  const patch = verdict.configPatch as Record<string, unknown>;
  const docsOnlyIds = [
    'critique-loop-profile',
    'credential-scope',
    'issue-authoring-companion',
    'up-to-date-head-ruleset',
    'bootstrap-execution-mode',
  ];
  for (const id of docsOnlyIds) {
    const item = loadOnboardingHearingCatalog().items.find(
      (entry) => entry.id === id,
    );
    assert.ok(item, `catalog missing ${id}`);
    const topLevelKey = item?.mapsToConfig?.split('/').filter(Boolean)[0];
    if (topLevelKey !== undefined) {
      assert.equal(topLevelKey in patch, false, `${id} leaked into the patch`);
    }
  }
  assert.equal('claimTiming' in patch, false);
  assert.equal('labels' in patch, false);
  // Still surfaced for a human, just never as an invented config key.
  assert.match(verdict.policyDocument as string, /### Claim Timing/);
  assert.match(verdict.policyDocument as string, /repository-override/);
  assert.match(verdict.policyDocument as string, /### IDD Label Names/);
  assert.match(verdict.policyDocument as string, /custom-taxonomy/);
  assert.doesNotMatch(
    verdict.policyDocument as string,
    /### Merge Policy[\s\S]*### Merge Policy/,
  );
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc writes the template only under --apply, never without it', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const docPath = join(root, 'policy-doc.md');

  const dryRun = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--write-policy-doc',
    docPath,
  ]);
  assert.equal(dryRun.status, 0);
  assert.equal(existsSync(docPath), false);

  const applied = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    docPath,
  ]);
  assert.equal(applied.status, 0);
  assert.equal(existsSync(docPath), true);
  assert.equal(applied.verdict.writtenPolicyDocPath, resolve(docPath));

  const root2 = makeFixtureDir();
  writeRecordPolicyFixture(root2);
  const transcript2 = confirmTranscript(root2, buildValidHearAnswers());
  const transcriptPath2 = join(root2, 'transcript.json');
  writeFileSync(transcriptPath2, JSON.stringify(transcript2));
  const appliedNoDocFlag = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath2,
    '--target',
    root2,
    '--apply',
  ]);
  assert.equal(appliedNoDocFlag.status, 0);
  assert.equal(appliedNoDocFlag.verdict.writtenPolicyDocPath, null);
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc wraps a long freeform credential-scope answer to no more than 80 columns (#3227)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  // Long enough (and space-containing) to have previously produced a
  // >80-column line before #3227's wrap fix -- mirrors the reported
  // reproduction's 388-column freeform line.
  answers['credential-scope'] =
    'A GitHub App installation access token scoped narrowly to only this ' +
    'one repository, generated fresh for every workflow run and rotated ' +
    'automatically so no long-lived credential is ever stored at rest';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const docPath = join(root, 'policy-doc.md');

  const { status } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    docPath,
  ]);
  assert.equal(status, 0);
  const lines = readFileSync(docPath, 'utf8').split('\n');
  for (const line of lines) {
    assert.ok(
      line.length <= 80,
      `expected every line to be <= 80 columns, got ${line.length}: ${line}`,
    );
  }
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc preserves internal multiple spaces in a wrapped freeform answer written to disk (#3227 review)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  // Long enough to force a wrap, with a deliberate double space inside a
  // run of text on each side of the expected wrap point -- Copilot review
  // caught that the original word-wrap collapsed internal whitespace runs
  // to a single space when it rebuilt a wrapped line, which silently
  // changes the recorded value (rendered inside an inline code span)
  // rather than only inserting line breaks. Exercises the actual
  // --apply --write-policy-doc file-writing path (#3227 review round 3),
  // not just the dry-run policyDocument field.
  answers['credential-scope'] =
    'A GitHub App  installation token scoped narrowly to this one ' +
    'repository only, rotated automatically every  quarter by the ' +
    'security team without manual intervention';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const docPath = join(root, 'policy-doc.md');

  const { status } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    docPath,
  ]);
  assert.equal(status, 0);
  const doc = readFileSync(docPath, 'utf8');
  assert.match(doc, /App {2}installation/);
  assert.match(doc, /every {2}quarter/);
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc keeps a wrap-required word before a multi-space run on its own line within 80 columns (#3227 review round 2)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  // A 60-character run of "w", then a single-spaced "x", then a
  // double-spaced "yyyyyyyyyy z" -- constructed so the greedy wrap
  // must decide whether to break *before* the unbreakable "x  yyyyyyyyyy"
  // unit (keeping every line within width) or glue that unit onto
  // whatever was already accumulated (overflowing width unnecessarily).
  // Copilot review's round-2 pass flagged that the first fix attempt did
  // the latter; this asserts the actual bound, not just that the double
  // space survives (the "preserves internal multiple spaces" test above
  // already covers survival).
  answers['credential-scope'] = `${'w'.repeat(60)} x  yyyyyyyyyy z`;
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const docPath = join(root, 'policy-doc.md');

  const { status } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    docPath,
  ]);
  assert.equal(status, 0);
  const doc = readFileSync(docPath, 'utf8');
  assert.match(doc, /x {2}yyyyyyyyyy/);
  for (const line of doc.split('\n')) {
    assert.ok(
      line.length <= 80,
      `expected every line to be <= 80 columns, got ${line.length}: ${line}`,
    );
  }
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc still emits a lone over-width unit whole when it cannot be split further (#3227 review round 2)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  // A 68-character run of "a" glued to "verifythis" by a double space
  // forms a single unbreakable unit wider than 80 columns on its own --
  // the pre-existing single-long-token exception (a lone word longer
  // than `width` is emitted whole rather than force-cut) now also
  // covers a multi-space-glued unit, not only a literal single word.
  answers['credential-scope'] = `${'a'.repeat(68)}  verifythis`;
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
  ]);
  const doc = verdict.policyDocument as string;
  assert.match(doc, new RegExp(`${'a'.repeat(68)} {2}verifythis`));
});

test("bin/idd-onboard.mjs --record-policy --write-policy-doc output passes the template's own markdownlint config (#3227)", (t) => {
  if (!MARKDOWNLINT_BIN) {
    // Expected on the bare-node lane (lint.yml) -- see the block comment
    // above resolveBinScript/tryResolveBinScript.
    t.skip('markdownlint-cli2 is not installed in this environment');
    return;
  }
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  answers['credential-scope'] =
    'A GitHub App installation access token scoped narrowly to only this ' +
    'one repository, generated fresh for every workflow run and rotated ' +
    'automatically so no long-lived credential is ever stored at rest';
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const docPath = join(root, 'policy-doc.md');

  const { status } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    docPath,
  ]);
  assert.equal(status, 0);

  const markdownlintResult = spawnSync(
    process.execPath,
    [
      MARKDOWNLINT_BIN,
      '--config',
      join(REPO_ROOT, 'idd-template', '.markdownlint.yml'),
      docPath,
    ],
    // cwd: root (not this repo's own root) -- markdownlint-cli2 also
    // auto-discovers a `.markdownlint-cli2.yaml`/`.markdownlint.yml` from
    // the *process* cwd even when --config and the linted file both sit
    // elsewhere (confirmed empirically: running from this repo's root
    // pulls in its own stricter `.markdownlint.yml`, which `extends
    // '@kurone-kito/markdownlint-config'` rather than the lenient
    // template config this test means to check against). `root` has no
    // such config of its own, matching a real adopter repository where
    // `idd-template/.markdownlint.yml` is copied to the repo root with
    // nothing stricter layered on top.
    { cwd: root, encoding: 'utf8' },
  );
  assert.equal(
    markdownlintResult.status,
    0,
    `markdownlint-cli2 findings against the written policy doc:\n${markdownlintResult.stdout}${markdownlintResult.stderr}`,
  );
});

// ---------------------------------------------------------------------------
// --record-policy --write-policy-doc confinement, anti-clobber, and
// config.json write guard (#3292)
// ---------------------------------------------------------------------------

test('bin/idd-onboard.mjs --record-policy --write-policy-doc refuses to overwrite an existing plain file that is not its own generated output, and --force overrides it (#3292)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  // AGENTS.md mirrors the issue's own reproduction: an adopter-authored
  // file a reader could reasonably point --write-policy-doc at.
  const docPath = join(root, 'AGENTS.md');
  const handWritten = '# Adopter-authored AGENTS.md\n\nHand-written content.\n';
  writeFileSync(docPath, handWritten);
  const before = snapshotTree(root);

  const refused = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
      '--apply',
      '--write-policy-doc',
      docPath,
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(refused.status, 2);
  assert.match(String(refused.stderr), /refusing to overwrite/);
  // Neither AGENTS.md nor .github/idd/config.json changed.
  assertTreeUnchanged(root, before);

  const forced = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    docPath,
    '--force',
  ]);
  assert.equal(forced.status, 0);
  assert.equal(forced.verdict.writtenPolicyDocPath, resolve(docPath));
  assert.match(
    readFileSync(docPath, 'utf8'),
    /# IDD Policy Configuration Record/,
  );
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc refuses a destination outside --target, writing nothing (#3292)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const before = snapshotTree(root);
  // A dedicated tracked tmp dir (not a fixed filename directly under the
  // shared tmpdir() -- this repository's heavy concurrent-session load
  // could otherwise collide two parallel test runs on the same path,
  // #3292 review): inside the --allow-root-widened confined root, but
  // still outside --target itself, which is what this guard checks.
  const outsideDocPath = join(
    trackedMkdtemp('idd-onboard-outside-'),
    'outside-policy-doc.md',
  );

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
      '--apply',
      '--write-policy-doc',
      outsideDocPath,
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assert.match(String(result.stderr), /must resolve inside --target/);
  assert.equal(existsSync(outsideDocPath), false);
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc refuses a destination that is itself a symlink, leaving the link target unchanged (#3292)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const outsideFile = join(trackedMkdtemp('idd-onboard-outside-'), 'evil.md');
  writeFileSync(outsideFile, '# pre-existing\n');
  const docPath = join(root, 'policy-doc.md');
  symlinkSync(outsideFile, docPath);

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
      '--apply',
      '--write-policy-doc',
      docPath,
      // #3292 review (CodeRabbit): without --allow-root, root's own
      // location outside this test process's cwd trips
      // resolveConfinedDirectory's unrelated --target confinement check
      // first, so this never actually reached the destination-safety
      // guard under test. --allow-root tmpdir() clears that unrelated
      // check, and the stderr match below pins down which guard fired.
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assert.match(String(result.stderr), /non-plain-file entry/);
  assert.equal(readFileSync(outsideFile, 'utf8'), '# pre-existing\n');
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc refuses a destination that sits under a symlinked ancestor directory (#3292)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const outsideDir = trackedMkdtemp('idd-onboard-outside-');
  symlinkSync(outsideDir, join(root, 'docs-link'));
  const docPath = join(root, 'docs-link', 'policy-doc.md');

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
      '--apply',
      '--write-policy-doc',
      docPath,
      // See the sibling leaf-symlink test above for why --allow-root is
      // required here to actually reach the guard under test.
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assert.match(String(result.stderr), /non-directory .* sits on its path/);
  assert.equal(existsSync(join(outsideDir, 'policy-doc.md')), false);
});

test('bin/idd-onboard.mjs --record-policy refuses when .github/idd/config.json is a symlink to a file outside --target, with or without --write-policy-doc (#3292)', () => {
  const outsideConfigPath = join(
    trackedMkdtemp('idd-onboard-outside-'),
    'config.json',
  );
  const outsideConfigContent = JSON.stringify({
    markerPrefix: 'x',
    trustedMarkerActors: ['x'],
    commands: {
      'install-deps': 'x',
      'fix-validate': 'x',
      'pre-push-validate': 'x',
      'post-fix-validate': 'x',
    },
  });
  writeFileSync(outsideConfigPath, outsideConfigContent);

  for (const withDocFlag of [false, true]) {
    const root = makeFixtureDir();
    mkdirSync(join(root, '.github', 'idd'), { recursive: true });
    symlinkSync(outsideConfigPath, join(root, '.github', 'idd', 'config.json'));
    const transcriptPath = join(root, 'transcript.json');
    writeFileSync(
      transcriptPath,
      JSON.stringify({ version: '1.0.0', answers: [] }),
    );
    const extraArgs = withDocFlag
      ? ['--write-policy-doc', join(root, 'policy-doc.md')]
      : [];

    const result = spawnSync(
      process.execPath,
      [
        BIN_PATH,
        '--record-policy',
        '--transcript',
        transcriptPath,
        '--target',
        root,
        '--apply',
        ...extraArgs,
        // See the write-policy-doc symlink tests above for why
        // --allow-root is required here to actually reach the guard
        // under test rather than an unrelated --target confinement error.
        '--allow-root',
        tmpdir(),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 2, `withDocFlag=${withDocFlag}`);
    assert.match(
      String(result.stderr),
      /refusing to write \.github\/idd\/config\.json:.*non-plain-file entry/,
      `withDocFlag=${withDocFlag}`,
    );
  }
  assert.equal(readFileSync(outsideConfigPath, 'utf8'), outsideConfigContent);
});

test('bin/idd-onboard.mjs --record-policy --force --write-policy-doc .github/idd/config.json refuses the internal-file collision instead of clobbering config.json (#3292 review, Copilot)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const configPath = join(root, '.github', 'idd', 'config.json');
  const originalConfig = readFileSync(configPath, 'utf8');

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
      '--apply',
      '--force',
      '--write-policy-doc',
      configPath,
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assert.match(
    String(result.stderr),
    /must not resolve to \.github\/idd\/config\.json itself/,
  );
  assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
});

// NTFS (Windows' default filesystem) is case-insensitive but
// case-preserving, so this collision is only genuinely reproducible on
// the "Windows platform tests" CI lane -- ext4 (this repo's other
// lanes) is case-sensitive and would not exercise
// isSameExistingFile's dev/ino-identity comparison at all.
test('bin/idd-onboard.mjs --record-policy --force --write-policy-doc .github/idd/CONFIG.JSON refuses the case-insensitive-filesystem alias to config.json (#3292 review round 2, Copilot)', {
  skip: process.platform !== 'win32',
}, () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const configPath = join(root, '.github', 'idd', 'config.json');
  const originalConfig = readFileSync(configPath, 'utf8');
  const upperCaseAlias = join(root, '.github', 'idd', 'CONFIG.JSON');

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
      '--apply',
      '--force',
      '--write-policy-doc',
      upperCaseAlias,
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assert.match(
    String(result.stderr),
    /must not resolve to \.github\/idd\/config\.json itself/,
  );
  assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
});

test('bin/idd-onboard.mjs --record-policy --force --write-policy-doc <a hard link to config.json> refuses the alias, since realpathSync alone cannot see it (#3292 review round 3, Copilot)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const configPath = join(root, '.github', 'idd', 'config.json');
  const originalConfig = readFileSync(configPath, 'utf8');
  // A hard link is a second directory entry for the same inode -- unlike
  // a symlink, it has its own fully-canonical path with nothing for
  // realpathSync to resolve through, so only a dev/ino identity
  // comparison (not realpathSync) can recognize it as the same file.
  const hardLinkPath = join(root, '.github', 'idd', 'config-hardlink.json');
  linkSync(configPath, hardLinkPath);

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
      '--apply',
      '--force',
      '--write-policy-doc',
      hardLinkPath,
      '--allow-root',
      tmpdir(),
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assert.match(
    String(result.stderr),
    /must not resolve to \.github\/idd\/config\.json itself/,
  );
  assert.equal(readFileSync(configPath, 'utf8'), originalConfig);
  assert.equal(readFileSync(hardLinkPath, 'utf8'), originalConfig);
});

// Permission-denied is a distinct failure from ENOENT and must fail closed
// (never silently treated as "absent"). Skipped when running as root or on
// a platform where chmod does not restrict the owning user's own access
// (root ignores POSIX permission bits; Windows chmod semantics differ) --
// mirrors tests/idd-config.test.mts's own `canTestPermissionDenied` guard.
const canTestPermissionDenied =
  process.platform !== 'win32' &&
  typeof process.getuid === 'function' &&
  process.getuid() !== 0;

test('bin/idd-onboard.mjs --record-policy --write-policy-doc fails closed (never silently overwrites) on a permission-denied existing destination (#3292 review, Copilot)', {
  skip: !canTestPermissionDenied,
}, () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const docPath = join(root, 'policy-doc.md');
  const originalContent = '# pre-existing, unreadable\n';
  writeFileSync(docPath, originalContent);
  chmodSync(docPath, 0o000);

  try {
    const result = spawnSync(
      process.execPath,
      [
        BIN_PATH,
        '--record-policy',
        '--transcript',
        transcriptPath,
        '--target',
        root,
        '--apply',
        '--write-policy-doc',
        docPath,
        '--allow-root',
        tmpdir(),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 2);
    assert.match(
      String(result.stderr),
      /could not read the existing destination/,
    );
  } finally {
    chmodSync(docPath, 0o644);
  }
  assert.equal(readFileSync(docPath, 'utf8'), originalContent);
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc fails closed on a permission-denied ancestor directory, not treating it as absent (#3292 review, Copilot)', {
  skip: !canTestPermissionDenied,
}, () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const blockedDir = join(root, 'blocked');
  mkdirSync(blockedDir);
  const docPath = join(blockedDir, 'policy-doc.md');
  chmodSync(blockedDir, 0o000);

  try {
    const result = spawnSync(
      process.execPath,
      [
        BIN_PATH,
        '--record-policy',
        '--transcript',
        transcriptPath,
        '--target',
        root,
        '--apply',
        '--write-policy-doc',
        docPath,
        '--allow-root',
        tmpdir(),
      ],
      { encoding: 'utf8' },
    );
    assert.equal(result.status, 2);
    assert.match(String(result.stderr), /could not stat the destination/);
  } finally {
    chmodSync(blockedDir, 0o755);
  }
  assert.equal(existsSync(docPath), false);
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc creates a missing parent directory under --target instead of failing after config.json is already written (#3292 review, CodeRabbit)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  // docs/onboarding/ does not exist yet under root -- the destination
  // guard only refuses a *non-directory* ancestor, by design leaving a
  // genuinely absent one for the write path to create.
  const docPath = join(root, 'docs', 'onboarding', 'policy-doc.md');

  const { status, verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    docPath,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.writtenPolicyDocPath, resolve(docPath));
  assert.match(
    readFileSync(docPath, 'utf8'),
    /# IDD Policy Configuration Record/,
  );
  // config.json was genuinely merged and written too, not left stale by
  // an earlier partial failure on the doc write.
  const config = JSON.parse(
    readFileSync(join(root, '.github', 'idd', 'config.json'), 'utf8'),
  ) as Record<string, unknown>;
  assert.equal(config.mergePolicy, answers['merge-policy']);
});

test('bin/idd-onboard.mjs --record-policy --write-policy-doc allows re-running over its own unedited output, but refuses after a manual edit (#3292)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const docPath = join(root, 'policy-doc.md');
  const cliArgs = [
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--apply',
    '--write-policy-doc',
    docPath,
  ];

  const first = runCliBin(cliArgs);
  assert.equal(first.status, 0);
  const firstContent = readFileSync(docPath, 'utf8');
  assert.match(firstContent, /<!-- idd-onboard-generated-policy-document/);
  // The written file carries the sentinel, but the JSON verdict's
  // policyDocument field (also used for the stdout-only dry-run preview)
  // never does -- it stays exactly buildFilledPolicyDocument's own output
  // (#3292 review).
  assert.doesNotMatch(
    first.verdict.policyDocument as string,
    /idd-onboard-generated-policy-document/,
  );

  // Re-running over its own unedited output succeeds without --force.
  const second = runCliBin(cliArgs);
  assert.equal(second.status, 0);
  assert.equal(readFileSync(docPath, 'utf8'), firstContent);

  // Appending a line breaks the sentinel's self-consistency; re-running
  // without --force is now refused, and the edited content survives.
  const edited = `${firstContent}extra line\n`;
  writeFileSync(docPath, edited);
  const third = spawnSync(
    process.execPath,
    [BIN_PATH, ...cliArgs, '--allow-root', tmpdir()],
    { encoding: 'utf8' },
  );
  assert.equal(third.status, 2);
  assert.equal(readFileSync(docPath, 'utf8'), edited);
});

test('bin/idd-onboard.mjs --record-policy renders a not-installed companion answer as `not installed`, matching the --issue-mediated override text (#3292)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  // buildValidHearAnswers() answers issue-authoring-companion with its
  // documented default: the catalog's own hyphenated enum value
  // (hearing-catalog.json's "not-installed"), not the documented display
  // form ("not installed", used in policy-decisions.md and
  // issue-mediated-bootstrap.md).
  assert.equal(answers['issue-authoring-companion'], 'not-installed');
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { status, verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
  ]);
  assert.equal(status, 0);
  assert.match(
    verdict.policyDocument as string,
    /### Issue-Authoring Companion\n\n\*\*Status\*\*: `not installed`/,
  );
  assert.doesNotMatch(verdict.policyDocument as string, /`not-installed`/);
});

test('bin/idd-onboard.mjs --record-policy --force is accepted alone, and --help documents it under --record-policy (#3292)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));

  const { status } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--force',
  ]);
  assert.equal(status, 0);

  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /--force\s+allow --write-policy-doc to overwrite an/);
});

test("idd-template/ONBOARDING.md's Step 5 no longer describes --write-policy-doc as silently writing into the clone, and its CLI-assisted --record-policy bullet names the same --force exception as --help (#3292)", () => {
  const doc = readFileSync(ONBOARDING_DOC, 'utf8');
  assert.doesNotMatch(doc, /writes into the clone/);
  assert.match(doc, /refuses \(exit `2`\) a path resolving outside/);
  assert.match(doc, /`GEMINI\.md` unless\n {2}`--force`d\./);

  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  // The whole --record-policy intro paragraph (up to its first blank
  // line) must name the same --force exception ONBOARDING.md's bullet
  // does, alongside the same four agent-entry filenames.
  const helpIntro = /--record-policy \(#2282\):[\s\S]*?\n\n/.exec(help)?.[0];
  assert.ok(
    helpIntro,
    'expected --help to include a --record-policy intro paragraph',
  );
  assert.match(helpIntro as string, /GEMINI\.md/);
  assert.match(helpIntro as string, /--force/);
});

test('bin/idd-onboard.mjs --record-policy exits 2 when config.json does not already exist (post-import only)', () => {
  const root = makeFixtureDir();
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(
    transcriptPath,
    JSON.stringify({
      version: '1.0.0',
      confirmedAt: new Date().toISOString(),
      answers: [],
    }),
  );
  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
});

test('bin/idd-onboard.mjs --record-policy exits 2 and writes nothing when config.json parses to a non-object root (#2282 review follow-up)', () => {
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  writeFileSync(join(root, '.github', 'idd', 'config.json'), 'null\n');
  const answers = buildValidHearAnswers();
  const transcript = confirmTranscript(root, answers);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify(transcript));
  const before = snapshotTree(root);

  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--transcript',
      transcriptPath,
      '--target',
      root,
      '--apply',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs --record-policy requires --transcript', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const result = spawnSync(
    process.execPath,
    [BIN_PATH, '--record-policy', '--target', root],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
});

test('bin/idd-onboard.mjs --record-policy exits 1 on a malformed transcript, mode reflects --dry-run even with --apply also passed (#2282 review follow-up)', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const transcriptPath = join(root, 'transcript.json');
  writeFileSync(transcriptPath, JSON.stringify({ version: '1.0.0' }));
  const before = snapshotTree(root);

  const { status, verdict } = runCliBin([
    '--record-policy',
    '--transcript',
    transcriptPath,
    '--target',
    root,
    '--dry-run',
    '--apply',
  ]);
  assert.equal(status, 1);
  assert.equal(verdict.valid, false);
  assert.equal(verdict.mode, 'dry-run');
  assert.ok(Array.isArray(verdict.unresolved) && verdict.unresolved.length > 0);
  assertTreeUnchanged(root, before);
});

test('bin/idd-onboard.mjs exits 2 when --record-policy is combined with --import, --substitute, --verify, or --hear', () => {
  const root = makeFixtureDir();
  writeRecordPolicyFixture(root);
  const combos = [
    ['--record-policy', '--import', '--target', root],
    ['--record-policy', '--substitute', '--target', root],
    ['--record-policy', '--verify', '--target', root],
    ['--record-policy', '--hear', '--target', root],
  ];
  for (const args of combos) {
    const result = spawnSync(process.execPath, [BIN_PATH, ...args], {
      encoding: 'utf8',
    });
    assert.equal(result.status, 2, `expected exit 2 for: ${args.join(' ')}`);
  }
});

test('bin/idd-onboard.mjs exits 2 when --record-policy is combined with --hold', () => {
  const root = makeFixtureDir();
  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--record-policy',
      '--target',
      root,
      '--hold',
      '.cspell.config.yml',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
  assert.match(String(result.stderr), /does not accept flag\(s\)/);
  assert.match(String(result.stderr), /--hold/);
});

test('bin/idd-onboard.mjs --hear rejects --record-policy-only flags (--transcript, --write-policy-doc)', () => {
  const root = makeFixtureDir();
  const result = spawnSync(
    process.execPath,
    [
      BIN_PATH,
      '--hear',
      '--propose',
      '--target',
      root,
      '--transcript',
      'x.json',
    ],
    { encoding: 'utf8' },
  );
  assert.equal(result.status, 2);
});

test('bin/idd-onboard.mjs --help documents --record-policy, --transcript, and --write-policy-doc', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /--record-policy/);
  assert.match(help, /--transcript/);
  assert.match(help, /--write-policy-doc/);
  assert.match(help, /--issue-mediated/);
  assert.match(help, /--from-transcript/);
});

// ---------------------------------------------------------------------------
// #2216: resolveConfinedDirectory (--source / --target path confinement)
// ---------------------------------------------------------------------------

// Every scenario runs with cwd temporarily pointed at a freshly
// mkdtempSync-created sandbox (never the real repo cwd), mirroring the
// sandboxing idd-config.test.mts's withSandboxCwd already uses.
function withSandboxCwd<T>(run: (sandbox: string) => T): T {
  const originalCwd = process.cwd();
  const sandbox = trackedMkdtemp('idd-onboard-confine-');
  process.chdir(sandbox);
  try {
    return run(sandbox);
  } finally {
    process.chdir(originalCwd);
  }
}

test('resolveConfinedDirectory accepts a relative path that resolves inside the working directory', () => {
  withSandboxCwd((sandbox) => {
    mkdirSync(join(sandbox, 'nested'));
    const resolved = resolveConfinedDirectory('nested', '--target', []);
    assert.equal(resolved, join(sandbox, 'nested'));
  });
});

test('resolveConfinedDirectory accepts the working directory itself', () => {
  withSandboxCwd((sandbox) => {
    assert.equal(resolveConfinedDirectory('.', '--target', []), sandbox);
  });
});

test('resolveConfinedDirectory accepts a real child directory whose name happens to start with ".." (#2357 review: relative() false positive)', () => {
  withSandboxCwd((sandbox) => {
    mkdirSync(join(sandbox, '..foo'));
    const resolved = resolveConfinedDirectory('..foo', '--target', []);
    assert.equal(resolved, join(sandbox, '..foo'));
  });
});

test('resolveConfinedDirectory rejects a --target using ../ traversal that escapes the working directory', () => {
  withSandboxCwd((sandbox) => {
    const outside = trackedMkdtemp('idd-onboard-outside-');
    const traversal = relative(sandbox, outside);
    assert.throws(
      () => resolveConfinedDirectory(traversal, '--target', []),
      /--target resolves outside the confined root/,
    );
  });
});

test('resolveConfinedDirectory rejects an absolute path outside the confined root', () => {
  withSandboxCwd(() => {
    const outside = trackedMkdtemp('idd-onboard-outside-');
    assert.throws(
      () => resolveConfinedDirectory(outside, '--source', []),
      /--source resolves outside the confined root/,
    );
  });
});

test('resolveConfinedDirectory rejects a symlink that resolves outside the confined root', () => {
  withSandboxCwd((sandbox) => {
    const outside = trackedMkdtemp('idd-onboard-outside-');
    const link = join(sandbox, 'link-out');
    symlinkSync(outside, link, 'dir');
    assert.throws(
      () => resolveConfinedDirectory('link-out', '--target', []),
      /--target resolves outside the confined root/,
    );
  });
});

test('resolveConfinedDirectory accepts a path outside the working directory when covered by --allow-root', () => {
  withSandboxCwd(() => {
    const outside = trackedMkdtemp('idd-onboard-outside-');
    const resolved = resolveConfinedDirectory(outside, '--target', [outside]);
    assert.equal(resolved, resolve(outside));
  });
});

test('resolveConfinedDirectory accepts a nested path under an --allow-root root', () => {
  withSandboxCwd(() => {
    const outside = trackedMkdtemp('idd-onboard-outside-');
    const nested = join(outside, 'nested');
    mkdirSync(nested);
    const resolved = resolveConfinedDirectory(nested, '--target', [outside]);
    assert.equal(resolved, nested);
  });
});

test('resolveConfinedDirectory rejects a nonexistent --allow-root with a clear error', () => {
  withSandboxCwd((sandbox) => {
    const missing = join(sandbox, 'does-not-exist');
    assert.throws(
      () => resolveConfinedDirectory('.', '--target', [missing]),
      /--allow-root does not exist/,
    );
  });
});

test('resolveConfinedDirectory still rejects a --target that is not a directory at all', () => {
  withSandboxCwd((sandbox) => {
    const file = join(sandbox, 'not-a-dir');
    writeFileSync(file, 'x');
    assert.throws(
      () => resolveConfinedDirectory(file, '--target', []),
      /--target is not a directory/,
    );
  });
});

test('bin/idd-onboard.mjs --import rejects a --target outside the confined root, with a clear error and exit 2', () => {
  const outside = makeFixtureDir();
  try {
    execFileSync(
      process.execPath,
      [BIN_PATH, '--import', '--source', REPO_ROOT, '--target', outside],
      { encoding: 'utf8', cwd: REPO_ROOT, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    assert.fail('expected a non-zero exit');
  } catch (error) {
    const failed = error as { status?: number; stderr?: string };
    assert.equal(failed.status, 2);
    assert.match(
      String(failed.stderr),
      /--target resolves outside the confined root/,
    );
  }
});

test('bin/idd-onboard.mjs --import accepts a --target outside cwd once covered by --allow-root', () => {
  const { status, verdict } = runCliBin([
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    makeFixtureDir(),
  ]);
  assert.equal(status, 0);
  assert.equal(typeof verdict.target, 'string');
});

test('bin/idd-onboard.mjs --help documents --allow-root', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(help, /--allow-root <dir>/);
});

test('bin/idd-onboard.mjs --help warns that a broad --allow-root removes confinement', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  const normalized = help.replace(/\s+/g, ' ');
  const sections = normalized.split(
    /(?=--(?:substitute \(wave 1\)|import \(wave 2\)|verify \(wave 3\)|hear \(#2281\)|record-policy \(#2282\)):)/,
  );
  assert.equal(sections.length, 6);
  for (const section of sections.slice(1)) {
    assert.match(
      section,
      /filesystem root removes this confinement guarantee entirely/,
    );
    assert.match(
      section,
      /broad value \(e\.g\. a home directory\) substantially widens it instead/,
    );
  }
});

// ---------------------------------------------------------------------------
// #4245: --install-user-global and --uninstall through the CLI
//
// Every run uses a sandbox HOME with XDG_DATA_HOME, XDG_CONFIG_HOME, and
// CODEX_HOME set explicitly (or removed), so no test touches the real home
// directory. The installer runs on Windows since issue #5290, but each
// user-global file operation there starts PowerShell: the 2026-12-07 replay
// took about 4.5 minutes to install and about 23 to prepare. That exceeds the
// 15-minute `lint-windows` job, which does not include this file, so each test
// that installs skips there; the usage-error tests run everywhere.
// ---------------------------------------------------------------------------

const NO_USER_GLOBAL_INSTALL =
  process.platform === 'win32'
    ? 'each user-global file operation starts PowerShell on Windows (about 4.5 minutes to install and about 23 to prepare), more than the 15-minute lint-windows job, which does not run this file'
    : false;
const PACKAGE_JSON = JSON.parse(
  readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
) as { name: string; version: string };
const ONBOARD_SCRIPT_PATH = join(REPO_ROOT, 'scripts', 'idd-onboard.mjs');
const STATUS_WORDS = ['create', 'change', 'keep', 'remove', 'refuse', 'fail'];

interface UserGlobalSandbox {
  /** The sandbox top directory; the CLI runs with this as its working directory. */
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
}

/**
 * A sandbox HOME with the directories a real user already has: the installer
 * never creates the parent of a root it installs into.
 */
function makeUserGlobalSandbox(): UserGlobalSandbox {
  const root = realpathSync(trackedMkdtemp('idd-onboard-ug-'));
  const home = join(root, 'home');
  for (const dir of ['.local/share', '.config', '.claude', '.agents']) {
    mkdirSync(join(home, dir), { recursive: true });
  }
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, '.config'),
  };
  delete env.XDG_DATA_HOME;
  delete env.CODEX_HOME;
  return { root, home, env };
}

const dataRootIn = (sandbox: UserGlobalSandbox): string =>
  join(sandbox.home, '.local', 'share', 'idd-skill');
const claudeEntryIn = (sandbox: UserGlobalSandbox): string =>
  join(sandbox.home, '.claude', 'CLAUDE.md');
const codexEntryIn = (sandbox: UserGlobalSandbox): string =>
  join(sandbox.home, '.codex', 'AGENTS.md');
const opencodeEntryIn = (sandbox: UserGlobalSandbox): string =>
  join(sandbox.home, '.config', 'opencode', 'opencode.json');

interface UserGlobalRun {
  status: number | null;
  stdout: string;
  stderr: string;
}

/**
 * Run the CLI against a sandbox. The default entry point is the shipped
 * `bin/idd-onboard.mjs`; a test that needs `node --import` runs
 * `scripts/idd-onboard.mjs` directly. No `--allow-root` is added, because the
 * user-global modes reject it.
 */
function runUserGlobal(
  sandbox: UserGlobalSandbox,
  args: string[],
  options: {
    env?: NodeJS.ProcessEnv;
    script?: string;
    execArgv?: string[];
  } = {},
): UserGlobalRun {
  const env = { ...sandbox.env, ...options.env };
  for (const name of [
    'HOME',
    'XDG_DATA_HOME',
    'XDG_CONFIG_HOME',
    'CODEX_HOME',
  ]) {
    const value = env[name];
    assert.ok(
      value === undefined || value.startsWith(sandbox.root),
      `${name}=${value} escapes the sandbox ${sandbox.root}`,
    );
  }
  const result = spawnSync(
    process.execPath,
    [...(options.execArgv ?? []), options.script ?? BIN_PATH, ...args],
    { cwd: sandbox.root, env, encoding: 'utf8' },
  );
  return {
    status: result.status,
    stdout: String(result.stdout),
    stderr: String(result.stderr),
  };
}

/** Every path under `root` with its type, link target, and content hash. */
function snapshotFull(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const stat = lstatSync(path);
      const rel = path.slice(root.length);
      if (stat.isSymbolicLink()) {
        out.push(`${rel} -> ${readlinkSync(path)}`);
      } else if (stat.isDirectory()) {
        out.push(`${rel}/`);
        visit(path);
      } else {
        out.push(
          `${rel} ${createHash('sha256').update(readFileSync(path)).digest('hex')}`,
        );
      }
    }
  };
  if (existsSync(root)) {
    visit(root);
  }
  return out;
}

/** The report lines of a run: everything before the first blank line. */
function reportLines(run: UserGlobalRun): string[] {
  const lines = run.stdout.split('\n');
  const blank = lines.indexOf('');
  return lines.slice(0, blank === -1 ? lines.length : blank);
}

/** The set of leading status words in a run's report lines. */
function statusSet(run: UserGlobalRun): string[] {
  return [
    ...new Set(reportLines(run).map((line) => line.split(' ')[0])),
  ].sort();
}

function install(sandbox: UserGlobalSandbox, ...args: string[]): UserGlobalRun {
  const run = runUserGlobal(sandbox, ['--install-user-global', ...args]);
  assert.equal(run.status, 0, run.stderr);
  return run;
}

test('bin/idd-onboard.mjs --help documents the user-global modes (#4245)', () => {
  const help = execFileSync(process.execPath, [BIN_PATH, '--help'], {
    encoding: 'utf8',
  });
  assert.match(
    help,
    /--install-user-global \[--harness <list>\] \[--dry-run\]/,
  );
  assert.match(help, /--uninstall \[--dry-run\]/);
  assert.match(help, /--harness <list>/);
  assert.match(help, /never runs them/);
});

test('a copied skill tree and version directory are named as unrecorded, with the move-aside recovery', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const seed = makeUserGlobalSandbox();
  const seeded = runUserGlobal(seed, ['--install-user-global'], {
    script: ONBOARD_SCRIPT_PATH,
  });
  assert.equal(seeded.status, 0, seeded.stderr);

  // Identical bytes, not in the receipt of this sandbox (issue #5551).
  const sandbox = makeUserGlobalSandbox();
  const copiedSkills: string[] = [];
  for (const root of ['.claude', '.agents']) {
    for (const skill of ['issue-authoring', 'idd-spec-audit']) {
      const from = join(seed.home, root, 'skills', skill, 'SKILL.md');
      const to = join(sandbox.home, root, 'skills', skill, 'SKILL.md');
      mkdirSync(dirname(to), { recursive: true });
      copyFileSync(from, to);
      copiedSkills.push(to);
    }
  }
  const versionDir = join(dataRootIn(sandbox), PACKAGE_JSON.version);
  cpSync(join(dataRootIn(seed), PACKAGE_JSON.version), versionDir, {
    recursive: true,
  });

  for (const args of [
    ['--install-user-global', '--dry-run'],
    ['--install-user-global'],
  ]) {
    const run = runUserGlobal(sandbox, args, { script: ONBOARD_SCRIPT_PATH });
    assert.equal(run.status, 0, run.stderr);
    assert.ok(
      run.stdout.includes(
        'Kept but not recorded in the receipt. Each path below blocks distribution selection on the routes named after it:',
      ),
    );
    for (const skill of copiedSkills) {
      assert.ok(
        run.stdout.includes(
          `  ${skill} (global SKILL.md; blocks the unpinned and outside-Git routes)\n`,
        ),
      );
    }
    assert.ok(
      run.stdout.includes(
        `  ${versionDir} (version directory; blocks the unpinned and outside-Git routes, and bind)\n`,
      ),
    );
    assert.ok(
      run.stdout.includes(
        'move the skill directory that holds each named SKILL.md, or the named version directory, aside (rename it; do not delete it)',
      ),
    );
    assert.ok(
      run.stdout.includes('Rename each named payload file aside the same way.'),
    );
    assert.ok(run.stdout.includes('--install-user-global'));
  }
});

test('a clean install prints no unrecorded list', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const run = runUserGlobal(sandbox, ['--install-user-global'], {
    script: ONBOARD_SCRIPT_PATH,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout.includes('Kept but not recorded'), false);
});

test('a fresh install writes the payload, skills, entry files, and receipt, and prints the two commands without spawning anything', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const scratch = trackedMkdtemp('idd-onboard-spy-');
  const log = join(scratch, 'spawn.log');
  const spy = join(scratch, 'spy.mjs');
  writeFileSync(
    spy,
    [
      "import childProcess from 'node:child_process';",
      "import { appendFileSync } from 'node:fs';",
      "import { syncBuiltinESMExports } from 'node:module';",
      'const log = process.env.IDD_TEST_SPAWN_LOG;',
      "for (const name of ['spawn', 'spawnSync', 'exec', 'execSync', 'execFile', 'execFileSync', 'fork']) {",
      '  childProcess[name] = () => {',
      '    appendFileSync(log, "call " + name + "\\n");',
      "    throw new Error('spawn spy: ' + name);",
      '  };',
      '}',
      'syncBuiltinESMExports();',
      "const namespace = await import('node:child_process');",
      "appendFileSync(log, namespace.spawnSync === childProcess.spawnSync ? 'armed\\n' : 'not-armed\\n');",
      '',
    ].join('\n'),
  );
  const control = join(scratch, 'control.mjs');
  writeFileSync(
    control,
    [
      "import { spawnSync } from 'node:child_process';",
      'try {',
      "  spawnSync('true');",
      '} catch {}',
      '',
    ].join('\n'),
  );
  const execArgv = ['--import', pathToFileURL(spy).href];
  const env = { IDD_TEST_SPAWN_LOG: log };

  // Positive control: the same preload records a script that does spawn, so
  // the empty log below is not a spy that never saw the ESM named imports.
  const controlRun = spawnSync(process.execPath, [...execArgv, control], {
    cwd: sandbox.root,
    env: { ...sandbox.env, ...env },
    encoding: 'utf8',
  });
  assert.equal(controlRun.status, 0, controlRun.stderr);
  assert.equal(readFileSync(log, 'utf8'), 'armed\ncall spawnSync\n');
  writeFileSync(log, '');

  const run = runUserGlobal(sandbox, ['--install-user-global'], {
    env,
    execArgv,
    script: ONBOARD_SCRIPT_PATH,
  });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(
    readFileSync(log, 'utf8'),
    'armed\n',
    'no child process may start',
  );

  // The package is not published, so both commands name the commit archive,
  // with the commit left as a placeholder (issue #5551).
  const archive =
    'https://codeload.github.com/kurone-kito/idd-skill/tar.gz/<commit>';
  const printed = run.stdout.split('\n');
  assert.ok(printed.includes(`  npm install -g ${archive}`));
  assert.ok(printed.includes(`  pnpm add -g ${archive}`));
  assert.equal(
    run.stdout.includes(`${PACKAGE_JSON.name}@`),
    false,
    'no registry package spec is printed',
  );
  assert.ok(run.stdout.includes('not published to a registry'));
  assert.ok(
    run.stdout.indexOf(`npm install -g ${archive}`) >
      run.stdout.lastIndexOf('create '),
    'the commands follow the report lines',
  );

  const dataRoot = dataRootIn(sandbox);
  const versionDir = join(dataRoot, PACKAGE_JSON.version);
  assert.equal(readlinkSync(join(dataRoot, 'current')), versionDir);
  assert.ok(
    existsSync(
      join(
        versionDir,
        '.github',
        'instructions',
        'idd-overview-core.instructions.md',
      ),
    ),
  );
  assert.ok(existsSync(join(versionDir, 'user-global', 'entry.md')));
  assert.ok(existsSync(join(dataRoot, 'receipt.json')));
  for (const root of ['.claude', '.agents']) {
    for (const skill of ['issue-authoring', 'idd-spec-audit']) {
      assert.ok(
        existsSync(join(sandbox.home, root, 'skills', skill, 'SKILL.md')),
      );
    }
  }
  // With --harness omitted all three entry files are edited.
  assert.ok(existsSync(claudeEntryIn(sandbox)));
  assert.ok(existsSync(codexEntryIn(sandbox)));
  assert.ok(existsSync(opencodeEntryIn(sandbox)));
  assert.deepEqual(statusSet(run), ['create']);
});

test('--dry-run installs nothing, prints no commands, and exits 0 when the plan has no refusal; the same for --uninstall --dry-run', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const empty = snapshotFull(sandbox.root);

  const plan = runUserGlobal(sandbox, ['--install-user-global', '--dry-run']);
  assert.equal(plan.status, 0, plan.stderr);
  assert.deepEqual(snapshotFull(sandbox.root), empty);
  assert.deepEqual(statusSet(plan), ['create']);
  assert.doesNotMatch(plan.stdout, /npm install -g/);
  assert.equal(plan.stderr, '');

  install(sandbox);
  const installed = snapshotFull(sandbox.root);
  const removal = runUserGlobal(sandbox, ['--uninstall', '--dry-run']);
  assert.equal(removal.status, 0, removal.stderr);
  assert.deepEqual(snapshotFull(sandbox.root), installed);
  assert.deepEqual(statusSet(removal), ['remove']);

  // A plan against an installed tree of the same version keeps everything.
  const again = runUserGlobal(sandbox, ['--install-user-global', '--dry-run']);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(statusSet(again), ['keep']);
  assert.deepEqual(snapshotFull(sandbox.root), installed);
});

test('--dry-run exits 1 and names the receipt for a corrupt receipt, in both modes, and a real run prints no commands', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  mkdirSync(dataRootIn(sandbox));
  const receipt = join(dataRootIn(sandbox), 'receipt.json');
  writeFileSync(receipt, '{ not json');
  const before = snapshotFull(sandbox.root);

  for (const args of [
    ['--install-user-global', '--dry-run'],
    ['--uninstall', '--dry-run'],
    ['--install-user-global'],
    ['--uninstall'],
  ]) {
    const run = runUserGlobal(sandbox, args);
    assert.equal(run.status, 1, `${args.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /^idd-onboard: refuse: /u);
    assert.ok(
      run.stderr.includes(receipt),
      `${args.join(' ')} names the receipt`,
    );
    assert.equal(
      run.stdout,
      '',
      `${args.join(' ')} prints no lines or commands`,
    );
    assert.deepEqual(snapshotFull(sandbox.root), before);
  }
});

test('S1: --uninstall refuses before any removal when an installed payload file was edited, and leaves the file in place', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  install(sandbox);
  const edited = join(
    dataRootIn(sandbox),
    PACKAGE_JSON.version,
    '.github',
    'instructions',
    'idd-overview-core.instructions.md',
  );
  writeFileSync(edited, `${readFileSync(edited, 'utf8')}\nuser edit\n`);
  const before = snapshotFull(sandbox.root);

  const run = runUserGlobal(sandbox, ['--uninstall']);
  assert.equal(run.status, 1);
  assert.match(run.stderr, /^idd-onboard: refuse: /u);
  assert.ok(run.stderr.includes(edited), 'the edited path is named');
  assert.equal(run.stdout, '');
  assert.deepEqual(snapshotFull(sandbox.root), before);
  assert.match(readFileSync(edited, 'utf8'), /user edit/);
});

test('--install-user-global refuses a reinstall over a forged whole-file record for CLAUDE.md, exits 1, and leaves the file as it was (#4327)', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  install(sandbox);
  const claude = claudeEntryIn(sandbox);
  const mine = '# My own notes\n\nKeep me exactly.\n';
  writeFileSync(claude, mine);
  const receiptPath = join(dataRootIn(sandbox), 'receipt.json');
  const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as {
    entries: { path: string; sha256?: string }[];
  };
  const record = receipt.entries.find((entry) => entry.path === claude);
  assert.ok(record, 'install lists CLAUDE.md');
  record.sha256 = createHash('sha256').update(mine).digest('hex');
  writeFileSync(receiptPath, `${JSON.stringify(receipt, null, 2)}\n`);
  const before = snapshotFull(sandbox.root);

  for (const args of [
    ['--install-user-global', '--dry-run'],
    ['--install-user-global'],
  ]) {
    const run = runUserGlobal(sandbox, args);
    assert.equal(run.status, 1, `${args.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /^idd-onboard: refuse: /u);
    assert.ok(run.stderr.includes(claude), `${args.join(' ')} names ${claude}`);
    assert.equal(run.stdout, '');
    assert.equal(readFileSync(claude, 'utf8'), mine);
    assert.deepEqual(snapshotFull(sandbox.root), before);
  }
});

test('S2: --install-user-global refuses before any write when the data root is a symbolic link out of the sandbox', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const sentinel = realpathSync(trackedMkdtemp('idd-onboard-sentinel-'));
  writeFileSync(join(sentinel, 'keep.txt'), 'sentinel\n');
  const xdgData = join(sandbox.root, 'xdg-data');
  mkdirSync(xdgData);
  symlinkSync(sentinel, join(xdgData, 'idd-skill'), 'dir');
  const before = snapshotFull(sandbox.root);
  const sentinelBefore = snapshotFull(sentinel);

  for (const args of [
    ['--install-user-global'],
    ['--install-user-global', '--dry-run'],
  ]) {
    const run = runUserGlobal(sandbox, args, {
      env: { XDG_DATA_HOME: xdgData },
    });
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /^idd-onboard: refuse: /u);
    assert.ok(
      run.stderr.includes(join(xdgData, 'idd-skill')),
      'the data root is named',
    );
    assert.equal(run.stdout, '');
    assert.deepEqual(snapshotFull(sandbox.root), before);
    assert.deepEqual(snapshotFull(sentinel), sentinelBefore);
  }
});

test('--harness claude writes the Claude entry file and nothing under the Codex or OpenCode roots; --uninstall then leaves those roots alone', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  // The Codex and OpenCode roots hold user files that must come through byte
  // for byte, with their modification times.
  const codexRoot = join(sandbox.home, '.codex');
  const opencodeRoot = join(sandbox.home, '.config', 'opencode');
  mkdirSync(codexRoot);
  mkdirSync(opencodeRoot);
  writeFileSync(join(codexRoot, 'AGENTS.md'), 'my codex notes\n');
  writeFileSync(join(opencodeRoot, 'opencode.json'), '{"theme":"dark"}\n');
  const seed = snapshotFull(sandbox.root);
  const foreignModified = [
    join(codexRoot, 'AGENTS.md'),
    join(opencodeRoot, 'opencode.json'),
  ].map((path) => [path, statSync(path).mtimeMs]);

  const run = install(sandbox, '--harness', 'claude');
  assert.ok(existsSync(claudeEntryIn(sandbox)));
  assert.ok(existsSync(join(dataRootIn(sandbox), 'receipt.json')));
  assert.ok(existsSync(join(dataRootIn(sandbox), PACKAGE_JSON.version)));
  assert.ok(
    existsSync(join(sandbox.home, '.agents', 'skills', 'issue-authoring')),
  );
  assert.equal(
    readFileSync(join(codexRoot, 'AGENTS.md'), 'utf8'),
    'my codex notes\n',
  );
  assert.equal(
    readFileSync(join(opencodeRoot, 'opencode.json'), 'utf8'),
    '{"theme":"dark"}\n',
  );
  const foreignRoots = [codexRoot, opencodeRoot];
  const underForeignRoot = (text: string): boolean =>
    foreignRoots.some((root) => text.includes(root));
  assert.ok(!underForeignRoot(run.stdout), 'install reports no foreign path');
  const receipt = JSON.parse(
    readFileSync(join(dataRootIn(sandbox), 'receipt.json'), 'utf8'),
  ) as { entries: { path: string }[] };
  assert.ok(
    !receipt.entries.some((entry) => underForeignRoot(entry.path)),
    'the receipt lists no foreign path',
  );

  const removal = runUserGlobal(sandbox, ['--uninstall']);
  assert.equal(removal.status, 0, removal.stderr);
  assert.ok(!underForeignRoot(removal.stdout), 'uninstall reports none');
  assert.deepEqual(snapshotFull(sandbox.root), seed);
  for (const [path, mtimeMs] of foreignModified) {
    assert.equal(
      statSync(String(path)).mtimeMs,
      mtimeMs,
      `${path} was not touched`,
    );
  }
});

test('--harness claude into an unseeded sandbox creates no Codex or OpenCode directory', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  install(sandbox, '--harness', 'claude');
  assert.ok(existsSync(claudeEntryIn(sandbox)));
  assert.equal(existsSync(join(sandbox.home, '.codex')), false);
  assert.equal(existsSync(join(sandbox.home, '.config', 'opencode')), false);

  const removal = runUserGlobal(sandbox, ['--uninstall']);
  assert.equal(removal.status, 0, removal.stderr);
  assert.equal(existsSync(join(sandbox.home, '.codex')), false);
  assert.equal(existsSync(join(sandbox.home, '.config', 'opencode')), false);
});

test('--harness accepts a comma-separated list: duplicates collapse and the order is canonical', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const before = snapshotFull(sandbox.root);
  const run = runUserGlobal(sandbox, [
    '--install-user-global',
    '--dry-run',
    '--harness',
    'codex,claude,claude',
  ]);
  assert.equal(run.status, 0, run.stderr);
  const lines = reportLines(run);
  const claude = lines.indexOf(`create ${claudeEntryIn(sandbox)}`);
  const codex = lines.indexOf(`create ${codexEntryIn(sandbox)}`);
  assert.ok(claude !== -1 && codex !== -1 && claude < codex);
  assert.equal(lines.filter((line) => line.endsWith('CLAUDE.md')).length, 1);
  assert.ok(
    !lines.some((line) =>
      line.includes(join(sandbox.home, '.config', 'opencode')),
    ),
  );
  assert.deepEqual(snapshotFull(sandbox.root), before);
});

test('an unknown or empty --harness name is a usage error and writes nothing', () => {
  const sandbox = makeUserGlobalSandbox();
  const before = snapshotFull(sandbox.root);
  for (const value of [
    '',
    'bogus',
    'claude,',
    ',claude',
    'claude,,codex',
    'Claude',
    'claude, codex',
    'claude;codex',
  ]) {
    const run = runUserGlobal(sandbox, [
      '--install-user-global',
      '--harness',
      value,
    ]);
    assert.equal(
      run.status,
      2,
      `--harness ${JSON.stringify(value)}: ${run.stderr}`,
    );
    assert.match(run.stderr, /--harness/u);
    assert.equal(run.stdout, '');
    assert.deepEqual(snapshotFull(sandbox.root), before);
  }
  const missing = runUserGlobal(sandbox, [
    '--install-user-global',
    '--harness',
  ]);
  assert.equal(missing.status, 2);
  assert.match(missing.stderr, /missing value for argument: --harness/u);
  assert.deepEqual(snapshotFull(sandbox.root), before);
});

test('the user-global modes reject every other flag and every other stage with exit 2 and write nothing', () => {
  // An empty sandbox shows that no install happens. A sandbox that already
  // holds an install shows that no uninstall happens, which an empty one
  // cannot. The install is skipped on Windows (see NO_USER_GLOBAL_INSTALL), so
  // only the empty one runs there.
  const sandboxes = [makeUserGlobalSandbox()];
  if (!NO_USER_GLOBAL_INSTALL) {
    const installed = makeUserGlobalSandbox();
    install(installed);
    sandboxes.push(installed);
  }
  for (const sandbox of sandboxes) {
    const before = snapshotFull(sandbox.root);
    const foreign = [
      ['--force'],
      ['--apply'],
      ['--source', sandbox.root],
      ['--target', sandbox.root],
      ['--profile', 'vendored-node'],
      ['--hold', '.cspell.config.yml'],
      ['--allow-root', sandbox.root],
      ['--repo-name', 'my-app'],
      ['--transcript', 'x.json'],
    ];
    for (const mode of ['--install-user-global', '--uninstall']) {
      for (const flags of foreign) {
        const run = runUserGlobal(sandbox, [mode, ...flags]);
        assert.equal(
          run.status,
          2,
          `${mode} ${flags.join(' ')}: ${run.stderr}`,
        );
        assert.match(
          run.stderr,
          new RegExp(`${mode} does not accept flag\\(s\\): ${flags[0]}`, 'u'),
        );
        assert.equal(run.stdout, '');
        assert.deepEqual(snapshotFull(sandbox.root), before);
      }
    }
    const harness = runUserGlobal(sandbox, [
      '--uninstall',
      '--harness',
      'claude',
    ]);
    assert.equal(harness.status, 2);
    assert.match(
      harness.stderr,
      /--uninstall does not accept flag\(s\): --harness/u,
    );
    assert.deepEqual(snapshotFull(sandbox.root), before);

    const pairs = [
      ['--install-user-global', '--uninstall'],
      ['--install-user-global', '--import'],
      ['--uninstall', '--import'],
      ['--install-user-global', '--substitute'],
      ['--uninstall', '--verify'],
      ['--install-user-global', '--hear'],
      ['--uninstall', '--record-policy'],
    ];
    for (const args of pairs) {
      const run = runUserGlobal(sandbox, args);
      assert.equal(run.status, 2, `${args.join(' ')}: ${run.stderr}`);
      assert.match(run.stderr, /mutually exclusive/u);
      assert.deepEqual(snapshotFull(sandbox.root), before);
    }
  }
});

test('--harness is a usage error under every other stage, so --import --harness keeps failing', () => {
  const sandbox = makeUserGlobalSandbox();
  const before = snapshotFull(sandbox.root);
  for (const stage of [
    '--import',
    '--substitute',
    '--verify',
    '--hear',
    '--record-policy',
  ]) {
    const run = runUserGlobal(sandbox, [stage, '--harness', 'claude']);
    assert.equal(run.status, 2, `${stage}: ${run.stderr}`);
    assert.match(
      run.stderr,
      /--harness is accepted only with --install-user-global/u,
    );
  }
  const alone = runUserGlobal(sandbox, ['--harness', 'claude']);
  assert.equal(alone.status, 2);
  assert.match(
    alone.stderr,
    /--harness is accepted only with --install-user-global/u,
  );
  assert.deepEqual(snapshotFull(sandbox.root), before);
});

test('cycle: install, a second install, and uninstall leave the user text and every other path as they were', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const claude = claudeEntryIn(sandbox);
  const unrelated = join(sandbox.home, '.claude', 'settings.json');
  writeFileSync(claude, '# My Claude notes\n\nKeep me exactly.\n');
  writeFileSync(unrelated, '{"theme":"light"}\n');
  const seed = snapshotFull(sandbox.root);
  const seedClaude = readFileSync(claude);

  const first = install(sandbox);
  // The existing CLAUDE.md is edited in place; everything else is new.
  assert.deepEqual(statusSet(first), ['change', 'create']);
  assert.ok(reportLines(first).includes(`change ${claude}`));
  assert.ok(readFileSync(claude, 'utf8').startsWith('# My Claude notes'));
  assert.notDeepEqual(readFileSync(claude), seedClaude);
  const installed = snapshotFull(sandbox.root);

  const second = install(sandbox);
  assert.deepEqual(statusSet(second), ['keep']);
  assert.deepEqual(
    snapshotFull(sandbox.root),
    installed,
    'a second install changes no byte',
  );

  const removal = runUserGlobal(sandbox, ['--uninstall']);
  assert.equal(removal.status, 0, removal.stderr);
  assert.doesNotMatch(removal.stdout, /npm install -g/u);
  assert.ok(
    readFileSync(claude).equals(seedClaude),
    'CLAUDE.md is byte-identical to its seed',
  );
  assert.equal(readFileSync(unrelated, 'utf8'), '{"theme":"light"}\n');
  assert.deepEqual(snapshotFull(sandbox.root), seed);
});

test('the status words cover repoint, a kept directory, an already absent file, and an uninstall with nothing installed', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();

  // Nothing installed: the line is not a per-path line and is printed as is.
  const nothing = runUserGlobal(sandbox, ['--uninstall']);
  assert.equal(nothing.status, 0, nothing.stderr);
  assert.equal(nothing.stdout, 'no data root; nothing to remove\n');

  // A current link that predates the install is repointed, and its prior
  // target is printed.
  const dataRoot = dataRootIn(sandbox);
  const old = join(dataRoot, '0.0.1');
  mkdirSync(old, { recursive: true });
  symlinkSync(old, join(dataRoot, 'current'));
  const repoint = runUserGlobal(sandbox, ['--install-user-global']);
  assert.equal(repoint.status, 0, repoint.stderr);
  assert.deepEqual(statusSet(repoint), ['change', 'create']);
  assert.match(
    repoint.stdout,
    new RegExp(
      `^change ${join(dataRoot, 'current').replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} .*\\(prior target ${old.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\)$`,
      'mu',
    ),
  );

  // A file the user added beside a managed one keeps its directory; a managed
  // file that is already gone is reported as such.
  const skillDir = join(sandbox.home, '.claude', 'skills', 'issue-authoring');
  writeFileSync(join(skillDir, 'user-note.md'), 'mine\n');
  const gone = join(
    sandbox.home,
    '.agents',
    'skills',
    'issue-authoring',
    'SKILL.md',
  );
  rmSync(gone);
  const removal = runUserGlobal(sandbox, ['--uninstall']);
  assert.equal(removal.status, 0, removal.stderr);
  assert.deepEqual(statusSet(removal), ['keep', 'remove']);
  assert.match(
    removal.stdout,
    new RegExp(
      `^keep ${gone.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')} \\(already absent\\)$`,
      'mu',
    ),
  );
  assert.match(removal.stdout, /^keep .*issue-authoring \(not empty\)$/mu);
  assert.equal(readFileSync(join(skillDir, 'user-note.md'), 'utf8'), 'mine\n');
  for (const line of reportLines(removal)) {
    assert.ok(
      STATUS_WORDS.includes(line.split(' ')[0]),
      `unmapped line: ${line}`,
    );
  }
});

test('a write that fails after earlier writes exits 1, names the path on stderr, rolls back, and prints no commands', {
  skip:
    NO_USER_GLOBAL_INSTALL ||
    (typeof process.getuid === 'function' && process.getuid() === 0
      ? 'permission bits do not stop root'
      : false),
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const claudeRoot = join(sandbox.home, '.claude');
  const before = snapshotFull(sandbox.root);
  // The failing step is not the first write: the directory lines of the plan
  // are in apply order, and the data root (the payload) comes before the
  // skills directory, so there is something to roll back.
  const plan = reportLines(
    runUserGlobal(sandbox, ['--install-user-global', '--dry-run']),
  );
  const dataRootStep = plan.indexOf(`create ${dataRootIn(sandbox)}`);
  const skillsStep = plan.indexOf(`create ${join(claudeRoot, 'skills')}`);
  assert.ok(
    dataRootStep !== -1 && dataRootStep < skillsStep,
    'the data root is created before the skills directory',
  );
  chmodSync(claudeRoot, 0o555);
  try {
    const run = runUserGlobal(sandbox, ['--install-user-global']);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /^idd-onboard: fail: /u);
    assert.ok(
      run.stderr.includes(join(claudeRoot, 'skills')),
      'the failing path is named',
    );
    assert.match(run.stderr, /rolled back/u);
    assert.equal(
      run.stdout,
      '',
      'no report lines and no commands after a failure',
    );
  } finally {
    chmodSync(claudeRoot, 0o755);
  }
  assert.deepEqual(snapshotFull(sandbox.root), before);
});

test('an uninstall that stops partway exits 1 with fail, keeps the receipt for the rest, and a rerun finishes', {
  skip:
    NO_USER_GLOBAL_INSTALL ||
    (typeof process.getuid === 'function' && process.getuid() === 0
      ? 'permission bits do not stop root'
      : false),
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const seed = snapshotFull(sandbox.root);
  install(sandbox);
  const skillDir = join(sandbox.home, '.claude', 'skills', 'issue-authoring');
  chmodSync(skillDir, 0o555);
  try {
    const run = runUserGlobal(sandbox, ['--uninstall']);
    assert.equal(run.status, 1, run.stderr);
    assert.match(run.stderr, /^idd-onboard: fail: uninstall stopped at /u);
    assert.ok(run.stderr.includes(skillDir), 'the stopping path is named');
    assert.equal(run.stdout, '');
    // Removals before the stop are not rolled back; the receipt lists what
    // remains.
    const receipt = JSON.parse(
      readFileSync(join(dataRootIn(sandbox), 'receipt.json'), 'utf8'),
    ) as { entries: { path: string }[] };
    assert.ok(receipt.entries.some((entry) => entry.path.startsWith(skillDir)));
    assert.ok(
      !receipt.entries.some((entry) => entry.path === claudeEntryIn(sandbox)),
      'an earlier removal stays done',
    );
  } finally {
    chmodSync(skillDir, 0o755);
  }
  const rerun = runUserGlobal(sandbox, ['--uninstall']);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.deepEqual(snapshotFull(sandbox.root), seed);
});

test('a missing directory above an install root is a refusal that names it and writes nothing', {
  skip: NO_USER_GLOBAL_INSTALL,
}, () => {
  const sandbox = makeUserGlobalSandbox();
  const agents = join(sandbox.home, '.agents');
  rmSync(agents, { recursive: true });
  const before = snapshotFull(sandbox.root);
  for (const args of [
    ['--install-user-global'],
    ['--install-user-global', '--dry-run'],
    ['--install-user-global', '--harness', 'claude'],
  ]) {
    const run = runUserGlobal(sandbox, args);
    assert.equal(run.status, 1, `${args.join(' ')}: ${run.stderr}`);
    assert.match(run.stderr, /^idd-onboard: refuse: /u);
    assert.ok(run.stderr.includes(agents), `${args.join(' ')} names ${agents}`);
    assert.equal(run.stdout, '');
    assert.deepEqual(snapshotFull(sandbox.root), before);
  }
});

// ---------------------------------------------------------------------------
// #4705: distribution mode is explicit, session-bound, and read-only unless
// the caller chooses preparation or binding.
// ---------------------------------------------------------------------------

const DISTRIBUTION_TEST_COMMIT = 'a'.repeat(40);

function loadDistributionFixture(path: string): unknown {
  return JSON.parse(JSON.stringify(loadJson(path))) as unknown;
}

function distributionReportFor(sessionId: string): DistributionSelectionReport {
  const report = loadDistributionFixture(
    'fixtures/schemas/distribution-selection.valid.json',
  ) as DistributionSelectionReport;
  report.session.id = sessionId;
  return report;
}

function distributionServices(
  overrides: Partial<DistributionCliServices> = {},
): DistributionCliServices {
  return {
    inspect: ({ sessionId }) => distributionReportFor(sessionId),
    prepare: () => {
      throw new Error('unexpected preparation');
    },
    bind: () => {
      throw new Error('unexpected binding');
    },
    resolveCommit: () => DISTRIBUTION_TEST_COMMIT,
    readManifest: () =>
      loadDistributionFixture(
        'fixtures/schemas/distribution-manifest.valid.json',
      ),
    ...overrides,
  };
}

test('distribution inspect returns a schema-valid report and calls no writer', () => {
  const calls: string[] = [];
  const outcome = executeDistributionCli(
    {
      operation: 'inspect',
      targetRoot: '/target/repository',
      sessionId: 'inspect-session',
    },
    distributionServices({
      inspect: ({ cwd, sessionId }) => {
        calls.push(`inspect:${cwd}:${sessionId}`);
        return distributionReportFor(sessionId);
      },
      prepare: () => {
        calls.push('prepare');
        throw new Error('inspection called preparation');
      },
      bind: () => {
        calls.push('bind');
        throw new Error('inspection called binding');
      },
    }),
  );

  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(calls, ['inspect:/target/repository:inspect-session']);
  assert.deepEqual(
    validate(
      outcome.output,
      loadJson('schemas/distribution-selection.schema.json'),
    ),
    [],
  );
  assert.equal(
    (outcome.output as DistributionSelectionReport).session.id,
    'inspect-session',
  );
});

test('distribution inspect and bind sanitize Git repository overrides', () => {
  const environmentName = process.platform === 'win32' ? 'git_dir' : 'GIT_DIR';
  const previousValue = process.env[environmentName];
  process.env[environmentName] = 'caller-controlled-repository-override';
  const valuesDuringResolution: (string | undefined)[] = [];

  try {
    const inspect = executeDistributionCli(
      {
        operation: 'inspect',
        targetRoot: '/target/repository',
        sessionId: 'sanitized-inspect-session',
      },
      distributionServices({
        inspect: ({ sessionId }) => {
          valuesDuringResolution.push(process.env[environmentName]);
          return distributionReportFor(sessionId);
        },
      }),
    );
    assert.equal(inspect.exitCode, 0);
    assert.equal(
      process.env[environmentName],
      'caller-controlled-repository-override',
      'inspection restores the caller environment after resolution',
    );

    const bind = executeDistributionCli(
      {
        operation: 'bind',
        targetRoot: '/target/repository',
        sessionId: 'sanitized-bind-session',
      },
      distributionServices({
        bind: ({ sessionId }) => {
          valuesDuringResolution.push(process.env[environmentName]);
          return {
            status: 'created',
            authorized: true,
            report: distributionReportFor(sessionId),
          };
        },
      }),
    );
    assert.equal(bind.exitCode, 0);
    assert.deepEqual(valuesDuringResolution, [undefined, undefined]);
    assert.equal(
      process.env[environmentName],
      'caller-controlled-repository-override',
      'binding restores the caller environment after resolution',
    );
  } finally {
    if (previousValue === undefined) delete process.env[environmentName];
    else process.env[environmentName] = previousValue;
  }
});

test('distribution inspect refuses a valid report for a different session', () => {
  const outcome = executeDistributionCli(
    {
      operation: 'inspect',
      targetRoot: '/target/repository',
      sessionId: 'requested-session',
    },
    distributionServices({
      inspect: () => distributionReportFor('other-session'),
    }),
  );

  assert.equal(outcome.exitCode, 1);
  assert.match(outcome.message ?? '', /expected requested-session/u);
});

test('distribution rejects an unsupported operation without invoking a writer', () => {
  let calls = 0;
  const command = {
    operation: 'delete' as unknown as DistributionCliCommand['operation'],
    targetRoot: '/target/repository',
    sessionId: 'invalid-operation-session',
  };
  const outcome = executeDistributionCli(
    command,
    distributionServices({
      inspect: () => {
        calls += 1;
        return distributionReportFor(command.sessionId);
      },
      prepare: () => {
        calls += 1;
        throw new Error('unsupported operation reached preparation');
      },
      bind: () => {
        calls += 1;
        throw new Error('unsupported operation reached binding');
      },
    }),
  );

  assert.equal(outcome.exitCode, 1);
  assert.match(
    outcome.message ?? '',
    /unsupported distribution operation: delete/u,
  );
  assert.equal(calls, 0);
  assert.equal((outcome.output as { operation: string }).operation, 'delete');
});

test('distribution prepare verifies an immutable commit and argv data, then re-inspects without binding', () => {
  const calls: string[] = [];
  let preparedOptions: unknown;
  let manifestPath: string | undefined;
  const outcome = executeDistributionCli(
    {
      operation: 'prepare',
      targetRoot: '/target/repository',
      sourceRoot: '/source/checkout',
      sourceCommit: DISTRIBUTION_TEST_COMMIT,
      sessionId: 'prepare-session',
      helperArgv: ['--repo', 'owner/name with spaces', 'quote" and $HOME'],
    },
    distributionServices({
      inspect: ({ sessionId }) => {
        calls.push('inspect');
        return distributionReportFor(sessionId);
      },
      prepare: (options) => {
        calls.push('prepare');
        preparedOptions = options;
        return {
          sourceCommit: DISTRIBUTION_TEST_COMMIT,
          preparedPath: '/home/user/.local/share/idd-skill/prepared/test',
          fileCount: 4,
          reused: false,
        };
      },
      bind: () => {
        calls.push('bind');
        throw new Error('preparation called binding');
      },
      resolveCommit: (sourceRoot, requested) => {
        assert.equal(sourceRoot, '/source/checkout');
        assert.equal(requested, DISTRIBUTION_TEST_COMMIT);
        return DISTRIBUTION_TEST_COMMIT;
      },
      readManifest: (path) => {
        manifestPath = path;
        const manifest = loadDistributionFixture(
          'fixtures/schemas/distribution-manifest.valid.json',
        ) as { sourceCommit: string };
        manifest.sourceCommit = DISTRIBUTION_TEST_COMMIT;
        return manifest;
      },
    }),
  );

  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(calls, ['inspect', 'prepare', 'inspect']);
  assert.deepEqual(preparedOptions, {
    sourceRoot: '/source/checkout',
    sourceCommit: DISTRIBUTION_TEST_COMMIT,
    provenance: { kind: 'checkout', commit: DISTRIBUTION_TEST_COMMIT },
    invocation: {
      command: 'bin/idd-activation.mjs',
      argv: ['--repo', 'owner/name with spaces', 'quote" and $HOME'],
    },
  });
  assert.equal(manifestPath, '/home/user/.local/share/idd-skill/prepared/test');
  assert.equal((outcome.output as { operation: string }).operation, 'prepare');
});

test('distribution prepare reports staged recovery state after a writer failure', () => {
  let inspections = 0;
  const outcome = executeDistributionCli(
    {
      operation: 'prepare',
      targetRoot: '/target/repository',
      sourceRoot: '/source/checkout',
      sessionId: 'prepare-session',
    },
    distributionServices({
      inspect: ({ sessionId }) => {
        inspections += 1;
        return distributionReportFor(sessionId);
      },
      prepare: () => {
        throw new Error('receipt update stopped after staging');
      },
    }),
  );

  assert.equal(outcome.exitCode, 1);
  assert.equal(inspections, 2);
  assert.match(outcome.message ?? '', /receipt update stopped/u);
  assert.equal(
    (outcome.output as { selection?: DistributionSelectionReport }).selection
      ?.session.id,
    'prepare-session',
  );
});

// ---------------------------------------------------------------------------
// #5548: prepare reads its manifest through the shared no-follow reader, and a
// host that cannot read it refuses before the write instead of after it.
// ---------------------------------------------------------------------------

function distributionManifestFixture(): Record<string, unknown> {
  return loadDistributionFixture(
    'fixtures/schemas/distribution-manifest.valid.json',
  ) as Record<string, unknown>;
}

/** A `win32` helper substitute: a fake System32 and script, and a stub exec. */
function windowsManifestShim(manifestBytes: Buffer): {
  shim: FsOps;
  calls: string[][];
} {
  const root = makeFixtureDir();
  const system32 = join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  mkdirSync(system32, { recursive: true });
  writeFileSync(join(system32, 'powershell.exe'), '');
  const scriptPath = join(root, 'windows-nofollow.ps1');
  writeFileSync(scriptPath, '');
  const calls: string[][] = [];
  const windowsNoFollow = {
    platform: 'win32',
    env: { SystemRoot: root },
    scriptPath,
    execFile: (file: string, args: readonly string[]) => {
      calls.push([file, ...args]);
      return JSON.stringify({
        ok: true,
        bytes: manifestBytes.toString('base64'),
      });
    },
  };
  return {
    shim: { constants: {}, windowsNoFollow } as unknown as FsOps,
    calls,
  };
}

test('the prepared manifest read uses the Windows no-follow helper when O_NOFOLLOW is absent', () => {
  const manifest = distributionManifestFixture();
  const { shim, calls } = windowsManifestShim(
    Buffer.from(JSON.stringify(manifest)),
  );
  const preparedPath = realpathSync.native(makeFixtureDir());
  assert.equal(isNoFollowReadSupported(shim), true);
  assert.deepEqual(
    readPreparedDistributionManifest(preparedPath, shim),
    manifest,
  );
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.includes('read'), true);
  assert.equal(calls[0]?.includes(join(preparedPath, 'manifest.json')), true);
});

test('the prepared manifest read keeps refusing links, hard links and non-files', (t) => {
  const manifest = distributionManifestFixture();
  const text = JSON.stringify(manifest);
  // Each refusal below must come from the link or file check, never from a
  // missing path, so the plain read first shows the layout reads back.
  const assertRefused = (preparedPath: string): void => {
    assert.throws(
      () => readPreparedDistributionManifest(preparedPath),
      (error: unknown) => {
        assert.ok(error instanceof Error);
        assert.doesNotMatch(error.message, /ENOENT|no such file/iu);
        return true;
      },
    );
  };

  const plain = makeFixtureDir();
  writeFileSync(join(plain, 'manifest.json'), text);
  assert.deepEqual(readPreparedDistributionManifest(plain), manifest);

  const outside = makeFixtureDir();
  writeFileSync(join(outside, 'target.json'), text);
  const linked = makeFixtureDir();
  let linkCreated = true;
  try {
    symlinkSync(join(outside, 'target.json'), join(linked, 'manifest.json'));
  } catch {
    linkCreated = false;
  }
  if (linkCreated) assertRefused(linked);
  else
    t.diagnostic('a symbolic link cannot be created here; link case skipped');

  const multiLink = makeFixtureDir();
  writeFileSync(join(multiLink, 'manifest.json'), text);
  linkSync(join(multiLink, 'manifest.json'), join(multiLink, 'second.json'));
  assertRefused(multiLink);

  const directory = makeFixtureDir();
  mkdirSync(join(directory, 'manifest.json'));
  assertRefused(directory);
});

test('the prepared manifest read refuses without flags or helper', () => {
  const preparedPath = makeFixtureDir();
  writeFileSync(
    join(preparedPath, 'manifest.json'),
    JSON.stringify(distributionManifestFixture()),
  );
  // `windowsNoFollow: false` forces the refusal on every host, so the case does
  // not depend on whether a real helper exists on native Windows.
  const disabled = {
    constants: {},
    windowsNoFollow: false,
  } as unknown as FsOps;
  assert.equal(isNoFollowReadSupported(disabled), false);
  assert.throws(
    () => readPreparedDistributionManifest(preparedPath, disabled),
    /does not support the no-follow reads/u,
  );
  // A non-win32 platform override never reaches the helper either.
  const linux = {
    constants: {},
    windowsNoFollow: { platform: 'linux' },
  } as unknown as FsOps;
  assert.equal(isNoFollowReadSupported(linux), false);
  assert.throws(
    () => readPreparedDistributionManifest(preparedPath, linux),
    /does not support the no-follow reads/u,
  );
});

test('prepare refuses before any write when the manifest read is unsupported', () => {
  const calls: string[] = [];
  const outcome = executeDistributionCli(
    {
      operation: 'prepare',
      targetRoot: '/target/repository',
      sourceRoot: '/source/checkout',
      sessionId: 'prepare-session',
    },
    distributionServices({
      canReadManifest: () => false,
      prepare: () => {
        calls.push('prepare');
        throw new Error('prepare ran before the capability check');
      },
      readManifest: () => {
        calls.push('readManifest');
        throw new Error('the manifest was read after a refused prepare');
      },
    }),
  );

  assert.equal(outcome.exitCode, 1);
  const output = outcome.output as {
    operation: string;
    status: string;
    error: string;
    selection?: DistributionSelectionReport;
  };
  assert.equal(output.operation, 'prepare');
  assert.equal(output.status, 'failed');
  assert.match(
    output.error,
    /^this platform does not support the no-follow manifest read required for distribution preparation; refusing before any write$/u,
  );
  assert.equal(output.selection?.session.id, 'prepare-session');
  assert.deepEqual(calls, []);
});

test('prepare runs when the manifest read is supported', () => {
  const calls: string[] = [];
  const manifest = distributionManifestFixture();
  manifest.sourceCommit = DISTRIBUTION_TEST_COMMIT;
  const outcome = executeDistributionCli(
    {
      operation: 'prepare',
      targetRoot: '/target/repository',
      sourceRoot: '/source/checkout',
      sessionId: 'prepare-session',
    },
    distributionServices({
      canReadManifest: () => true,
      prepare: () => {
        calls.push('prepare');
        return {
          sourceCommit: DISTRIBUTION_TEST_COMMIT,
          preparedPath: '/home/user/.local/share/idd-skill/prepared/test',
          fileCount: 4,
          reused: false,
        };
      },
      readManifest: () => manifest,
    }),
  );

  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(calls, ['prepare']);
});

test('distribution bind reports partial and refused outcomes without success', () => {
  for (const status of ['partial', 'refused'] as const) {
    const outcome = executeDistributionCli(
      {
        operation: 'bind',
        targetRoot: '/target/repository',
        sessionId: `bind-${status}`,
      },
      distributionServices({
        bind: ({ sessionId }) => ({
          status,
          authorized: false,
          reason: `binding ${status} after filesystem refusal`,
          ...(status === 'partial'
            ? { stagedPath: '/global/.staging/binding-record' }
            : {}),
          report: distributionReportFor(sessionId),
        }),
      }),
    );

    assert.equal(outcome.exitCode, 1);
    assert.match(outcome.message ?? '', new RegExp(`binding ${status}`, 'u'));
    const output = outcome.output as {
      status: string;
      authorized: boolean;
      stagedPath?: string;
      selection: DistributionSelectionReport;
    };
    assert.equal(output.status, status);
    assert.equal(output.authorized, false);
    assert.equal(output.selection.session.id, `bind-${status}`);
    if (status === 'partial') {
      assert.equal(output.stagedPath, '/global/.staging/binding-record');
    }
  }
});

test('bin/idd-onboard.mjs distribution inspect validates its report and writes nothing', () => {
  const sandbox = makeUserGlobalSandbox();
  const before = snapshotFull(sandbox.root);
  const run = runUserGlobal(sandbox, [
    '--distribution',
    'inspect',
    '--session-id',
    'cli-session',
  ]);

  assert.equal(run.status, 0, run.stderr);
  const report = JSON.parse(run.stdout) as DistributionSelectionReport;
  assert.deepEqual(
    validate(report, loadJson('schemas/distribution-selection.schema.json')),
    [],
  );
  assert.equal(report.session.id, 'cli-session');
  assert.deepEqual(snapshotFull(sandbox.root), before);

  const missingSession = runUserGlobal(sandbox, ['--distribution', 'inspect']);
  assert.equal(missingSession.status, 2);
  assert.match(missingSession.stderr, /requires a non-empty --session-id/u);
  assert.deepEqual(snapshotFull(sandbox.root), before);

  const conflictingModes = runUserGlobal(sandbox, [
    '--distribution',
    'inspect',
    '--session-id',
    'cli-session',
    '--distribution',
    'bind',
  ]);
  assert.equal(conflictingModes.status, 2);
  assert.match(
    conflictingModes.stderr,
    /--distribution may be specified only once/u,
  );
  assert.deepEqual(snapshotFull(sandbox.root), before);
});

test('Git repository overrides are sanitized case-insensitively on Windows', () => {
  const names = ['git_dir', 'gIt_wOrK_tReE', 'git_config_global'] as const;
  const previousValues = new Map(
    names.map((name) => [name, process.env[name]] as const),
  );
  for (const [index, name] of names.entries()) {
    process.env[name] = `windows-git-override-${index}`;
  }

  try {
    const sanitized = sanitizedGitEnvironment('win32');
    for (const name of names) {
      assert.equal(sanitized[name], undefined);
    }

    const valuesDuringOperation = withSanitizedGitEnvironment(
      () => names.map((name) => process.env[name]),
      'win32',
    );
    assert.deepEqual(
      valuesDuringOperation,
      names.map(() => undefined),
    );
    for (const [index, name] of names.entries()) {
      assert.equal(process.env[name], `windows-git-override-${index}`);
    }
  } finally {
    for (const [name, value] of previousValues) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
});

test('bin/idd-onboard.mjs distribution prepare and bind preserve CLI data and status', {
  skip: NO_USER_GLOBAL_INSTALL,
}, (t) => {
  const sandbox = makeUserGlobalSandbox();
  const gitEnv = fixtureEnv();
  const targetRoot = sandbox.root;
  execFileSync(
    'git',
    ['init', '--quiet', '--initial-branch=main', targetRoot],
    { env: gitEnv, stdio: 'pipe' },
  );
  writeFileSync(join(targetRoot, 'README.md'), 'fixture repository\n');
  execFileSync('git', ['-C', targetRoot, 'add', 'README.md'], {
    env: gitEnv,
    stdio: 'pipe',
  });
  execFileSync(
    'git',
    [
      '-C',
      targetRoot,
      '-c',
      'user.name=IDD fixture',
      '-c',
      'user.email=idd-fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'create fixture repository',
    ],
    { env: gitEnv, stdio: 'pipe' },
  );
  execFileSync(
    'git',
    [
      '-C',
      targetRoot,
      'remote',
      'add',
      'origin',
      'https://github.com/fixture/distribution-cli.git',
    ],
    { env: gitEnv, stdio: 'pipe' },
  );

  // This source clone stands in for the working tree used by both fixture
  // installation and distribution preparation.
  const sourceRoot = join(targetRoot, 'source');
  execFileSync(
    'git',
    ['clone', '--quiet', '--shared', '--no-checkout', REPO_ROOT, sourceRoot],
    { env: gitEnv, stdio: 'pipe' },
  );
  execFileSync(
    'git',
    ['-C', sourceRoot, 'checkout', '--quiet', '--detach', 'HEAD'],
    {
      env: gitEnv,
      stdio: 'pipe',
    },
  );
  const templateDoc = 'idd-template/docs/idd-helper-scripts.md';
  writeFileSync(
    join(sourceRoot, templateDoc),
    readFileSync(join(REPO_ROOT, templateDoc)),
  );
  // The clone holds only committed files, so carry over the checkout's other
  // tracked edits and its untracked, non-ignored files, the way a dirty working
  // tree would be installed. Each entry keeps its mode, and a symlink stays a
  // symlink, so nothing is written through a link into another path.
  // A path is copied only while it is a regular file or a symlink; a path that
  // became a directory, or was removed, is a removal in the clone (#4943 review).
  const isCopyableEntry = (path: string): boolean => {
    try {
      const stat = lstatSync(join(REPO_ROOT, path));
      return stat.isFile() || stat.isSymbolicLink();
    } catch {
      return false;
    }
  };
  const mirrorCheckoutEntry = (path: string, stage: boolean): void => {
    const source = join(REPO_ROOT, path);
    const target = join(sourceRoot, path);
    rmSync(target, { recursive: true, force: true });
    if (!isCopyableEntry(path)) {
      return;
    }
    const stat = lstatSync(source);
    mkdirSync(dirname(target), { recursive: true });
    if (stat.isSymbolicLink()) {
      symlinkSync(readlinkSync(source), target);
    } else {
      writeFileSync(target, readFileSync(source));
      chmodSync(target, stat.mode & 0o777);
    }
    if (stage) {
      execFileSync('git', ['-C', sourceRoot, 'add', '--', path], {
        env: gitEnv,
        stdio: 'pipe',
      });
    }
  };
  // Additions are re-added so they stay tracked, and deletions are removed.
  const checkoutEdits = execFileSync(
    'git',
    ['-C', REPO_ROOT, 'diff', '--name-only', '--no-renames', '-z', 'HEAD'],
    { env: gitEnv, encoding: 'utf8', stdio: 'pipe' },
  )
    .split('\0')
    .filter((path) => path.length > 0);
  // A removed file may leave a directory that an added file replaces, so
  // removals go first.
  const checkoutRemovals = checkoutEdits.filter(
    (path) => !isCopyableEntry(path),
  );
  for (const path of [
    ...checkoutRemovals,
    ...checkoutEdits.filter((path) => !checkoutRemovals.includes(path)),
  ]) {
    mirrorCheckoutEntry(path, true);
  }
  // Untracked files stay untracked in the clone, so the untracked-payload
  // guard sees them as it would in a dirty checkout.
  const checkoutUntracked = execFileSync(
    'git',
    ['-C', REPO_ROOT, 'ls-files', '--others', '--exclude-standard', '-z'],
    { env: gitEnv, encoding: 'utf8', stdio: 'pipe' },
  )
    .split('\0')
    .filter((path) => path.length > 0);
  for (const path of checkoutUntracked) {
    mirrorCheckoutEntry(path, false);
  }
  const trackedPayloadDoc = 'idd-template/docs/idd-workflow.md';
  const payloadMarker = `<!-- tracked-payload-${process.pid}-${Date.now()} -->`;
  writeFileSync(
    join(sourceRoot, trackedPayloadDoc),
    `${readFileSync(join(sourceRoot, trackedPayloadDoc), 'utf8')}\n${payloadMarker}\n`,
  );

  const syncManifest = JSON.parse(
    readFileSync(join(sourceRoot, 'audit', 'sync-manifest.json'), 'utf8'),
  ) as { generatedBlocks: { id: string; paths: string[] }[] };
  const payloadBlock = syncManifest.generatedBlocks.find(
    (block) => block.id === 'idd-template-core-files',
  );
  assert.ok(payloadBlock, 'the core template payload block exists');
  assert.ok(
    payloadBlock.paths.includes(trackedPayloadDoc),
    'the tracked edit is part of the installed template payload',
  );
  const payloadPaths = new Set([
    ...payloadBlock.paths,
    'idd-template/user-global/entry.md',
    ...resolveHelperEntryClosure('bin/idd-activation.mjs', {
      packageRoot: sourceRoot,
      extraRuntimeFiles: readHelperExtraRuntimeFiles(sourceRoot),
    }),
  ]);
  const skillPayloadPrefixes = [
    'skills/issue-authoring/',
    'skills/idd-spec-audit/',
  ];
  const inspectTrackedPayloadSnapshot = () => {
    const untrackedPayloadPaths = execFileSync(
      'git',
      ['-C', sourceRoot, 'ls-files', '--others', '-z'],
      { env: gitEnv, encoding: 'utf8', stdio: 'pipe' },
    )
      .split('\0')
      .filter(
        (path) =>
          path.length > 0 &&
          (payloadPaths.has(path) ||
            skillPayloadPrefixes.some((prefix) => path.startsWith(prefix))),
      )
      .sort();
    if (untrackedPayloadPaths.length > 0) {
      return {
        kind: 'skip' as const,
        reason: `Untracked payload files prevent a complete tracked source snapshot: ${untrackedPayloadPaths.join(', ')}`,
      };
    }
    const sourceCommit = execFileSync(
      'git',
      [
        '-C',
        sourceRoot,
        '-c',
        'user.name=IDD fixture',
        '-c',
        'user.email=idd-fixture@example.invalid',
        '-c',
        'commit.gpgsign=false',
        'stash',
        'create',
      ],
      { env: gitEnv, encoding: 'utf8', stdio: 'pipe' },
    ).trim();
    assert.match(sourceCommit, /^[0-9a-f]{40}$/u);
    return { kind: 'ready' as const, sourceCommit };
  };

  // One untracked file under each installed skill bundle must each cause a
  // skip that names the exact path (#4949).
  const untrackedPayloadFixtures = [
    'skills/issue-authoring',
    'skills/idd-spec-audit',
  ].map((bundle) =>
    join(
      sourceRoot,
      bundle,
      `.idd-test-untracked-${process.pid}-${Date.now()}.md`,
    ),
  );
  for (const fixture of untrackedPayloadFixtures) {
    writeFileSync(fixture, 'untracked payload fixture\n');
  }
  try {
    const skipped = inspectTrackedPayloadSnapshot();
    assert.equal(skipped.kind, 'skip');
    if (skipped.kind === 'skip') {
      // The checkout may hold untracked payload files of its own, which the
      // guard reports too (#4943 review).
      const checkoutPayload = checkoutUntracked.filter(
        (path) =>
          payloadPaths.has(path) ||
          skillPayloadPrefixes.some((prefix) => path.startsWith(prefix)),
      );
      const paths = [
        ...untrackedPayloadFixtures.map((fixture) =>
          relative(sourceRoot, fixture).split(sep).join('/'),
        ),
        ...checkoutPayload,
      ].sort();
      assert.equal(
        skipped.reason,
        `Untracked payload files prevent a complete tracked source snapshot: ${paths.join(', ')}`,
      );
    }
  } finally {
    for (const fixture of untrackedPayloadFixtures) {
      rmSync(fixture, { force: true });
    }
  }

  const snapshot = inspectTrackedPayloadSnapshot();
  if (snapshot.kind === 'skip') {
    t.skip(snapshot.reason);
    return;
  }
  const sourceCommit = snapshot.sourceCommit;

  // Install from the same dirty tracked worktree whose full snapshot will be
  // used for preparation. The snapshot helper itself leaves the worktree and
  // index untouched; after verifying its tree, reset this temporary clone to
  // the snapshot because the CLI requires HEAD to equal --source-commit.
  const installed = runUserGlobal(sandbox, ['--install-user-global'], {
    script: join(sourceRoot, 'bin', 'idd-onboard.mjs'),
  });
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(
    execFileSync(
      'git',
      ['-C', sourceRoot, 'show', `${sourceCommit}:${templateDoc}`],
      {
        env: gitEnv,
        encoding: 'utf8',
        stdio: 'pipe',
      },
    ),
    readFileSync(join(sourceRoot, templateDoc), 'utf8'),
  );
  assert.equal(
    execFileSync(
      'git',
      ['-C', sourceRoot, 'show', `${sourceCommit}:${trackedPayloadDoc}`],
      {
        env: gitEnv,
        encoding: 'utf8',
        stdio: 'pipe',
      },
    ),
    readFileSync(join(sourceRoot, trackedPayloadDoc), 'utf8'),
  );
  assert.ok(
    execFileSync(
      'git',
      ['-C', sourceRoot, 'show', `${sourceCommit}:${trackedPayloadDoc}`],
      {
        env: gitEnv,
        encoding: 'utf8',
        stdio: 'pipe',
      },
    ).includes(payloadMarker),
    'the source commit contains the tracked template payload edit',
  );
  execFileSync('git', ['-C', sourceRoot, 'reset', '--hard', sourceCommit], {
    env: gitEnv,
    stdio: 'pipe',
  });
  assert.equal(
    execFileSync('git', ['-C', sourceRoot, 'rev-parse', 'HEAD'], {
      env: gitEnv,
      encoding: 'utf8',
      stdio: 'pipe',
    }).trim(),
    sourceCommit,
  );
  const helperArgv = [
    '--repo',
    'fixture/owner with spaces',
    'literal "$HOME" ; echo ignored',
  ];
  const sessionId = 'distribution-cli-session';

  const prepared = runUserGlobal(
    sandbox,
    [
      '--distribution',
      'prepare',
      '--session-id',
      sessionId,
      '--source',
      sourceRoot,
      '--source-commit',
      sourceCommit,
      '--helper-argv-json',
      JSON.stringify(helperArgv),
    ],
    {
      env: {
        GIT_DIR: join(targetRoot, '.git'),
        GIT_WORK_TREE: targetRoot,
      },
    },
  );
  assert.equal(prepared.status, 0, prepared.stderr);
  const preparedOutput = JSON.parse(prepared.stdout) as {
    operation: string;
    status: string;
    preparation: { preparedPath: string; sourceCommit: string };
    selection: DistributionSelectionReport;
  };
  assert.equal(preparedOutput.operation, 'prepare');
  assert.equal(preparedOutput.status, 'prepared');
  assert.equal(preparedOutput.preparation.sourceCommit, sourceCommit);
  assert.deepEqual(
    validate(
      preparedOutput.selection,
      loadJson('schemas/distribution-selection.schema.json'),
    ),
    [],
  );
  const manifest = JSON.parse(
    readFileSync(
      join(preparedOutput.preparation.preparedPath, 'manifest.json'),
      'utf8',
    ),
  ) as {
    components: { helper: { invocation: { command: string; argv: string[] } } };
  };
  assert.deepEqual(
    validate(manifest, loadJson('schemas/distribution-manifest.schema.json')),
    [],
  );
  assert.equal(
    manifest.components.helper.invocation.command,
    'bin/idd-activation.mjs',
  );
  assert.deepEqual(manifest.components.helper.invocation.argv, helperArgv);

  const bound = runUserGlobal(sandbox, [
    '--distribution',
    'bind',
    '--session-id',
    sessionId,
  ]);
  assert.equal(bound.status, 0, bound.stderr);
  const boundOutput = JSON.parse(bound.stdout) as {
    operation: string;
    status: string;
    authorized: boolean;
    selection: DistributionSelectionReport;
  };
  assert.equal(boundOutput.operation, 'bind');
  assert.equal(boundOutput.status, 'created');
  assert.equal(boundOutput.authorized, true);
  assert.equal(boundOutput.selection.session.id, sessionId);
  assert.equal(boundOutput.selection.session.binding, 'bound');
  assert.equal(boundOutput.selection.verdict, 'session-bound');
  assert.deepEqual(
    validate(
      boundOutput.selection,
      loadJson('schemas/distribution-selection.schema.json'),
    ),
    [],
  );
});

// ---------------------------------------------------------------------------
// #4245: structural guard. The two user-global modes add no write or removal
// of their own: the marked block of src/scripts/idd-onboard.mts calls only
// the install, uninstall, and plan functions of user-global-install.mts.
// ---------------------------------------------------------------------------

const ONBOARD_SOURCE_PATH = join(
  REPO_ROOT,
  'src',
  'scripts',
  'idd-onboard.mts',
);
const BLOCK_BEGIN = '// user-global modes: begin';
const BLOCK_END = '// user-global modes: end';
const MODULE_FUNCTIONS = [
  'planInstall',
  'installPayload',
  'planUninstall',
  'uninstallPayload',
];
/** The names the issue forbids, matched as whole identifiers. */
const FORBIDDEN_FS_NAMES = [
  'rm',
  'rmSync',
  'rmdir',
  'rmdirSync',
  'unlink',
  'unlinkSync',
  'rename',
  'renameSync',
  'writeFile',
  'writeFileSync',
  'appendFile',
  'appendFileSync',
  'mkdir',
  'mkdirSync',
  'copyFile',
  'copyFileSync',
  'cp',
  'cpSync',
  'symlink',
  'symlinkSync',
  'truncate',
  'truncateSync',
  'link',
  'linkSync',
];
/** The child-process names: the printed commands are never run. */
const FORBIDDEN_SPAWN_NAMES = [
  'spawn',
  'spawnSync',
  'exec',
  'execSync',
  'execFile',
  'execFileSync',
  'fork',
];
/** Dynamic routes to a module the static scan would not see. */
const FORBIDDEN_LOADERS = ['require', 'createRequire', 'import'];
/** Call targets the block may use besides its own functions and the four above. */
const ALLOWED_CALLS = [
  'markCliUsageError',
  'Map',
  'Set',
  'String',
  'Error',
  'if',
  'for',
  'while',
  'switch',
  'catch',
  'function',
  'return',
];

/**
 * Replace comments, string literals, and the static text of template literals
 * with spaces, keeping code (including `${...}` expressions) and every
 * newline in place.
 */
function blankLiteralsAndComments(source: string): string {
  const blank = (text: string): string => text.replace(/[^\n]/gu, ' ');
  // A frame is the text of a template literal, or code. A code frame opened by
  // `${` counts its own unclosed braces so the closing `}` ends it.
  const frames: { template: boolean; braces: number }[] = [
    { template: false, braces: 0 },
  ];
  let out = '';
  let index = 0;
  while (index < source.length) {
    const frame = frames[frames.length - 1];
    const char = source[index];
    const next = source[index + 1];
    if (frame.template) {
      if (char === '\\') {
        out += blank(source.slice(index, index + 2));
        index += 2;
      } else if (char === '`') {
        frames.pop();
        out += ' ';
        index += 1;
      } else if (char === '$' && next === '{') {
        frames.push({ template: false, braces: 0 });
        out += '  ';
        index += 2;
      } else {
        out += blank(char);
        index += 1;
      }
    } else if (char === '/' && next === '/') {
      const end = source.indexOf('\n', index);
      const stop = end === -1 ? source.length : end;
      out += blank(source.slice(index, stop));
      index = stop;
    } else if (char === '/' && next === '*') {
      const end = source.indexOf('*/', index + 2);
      const stop = end === -1 ? source.length : end + 2;
      out += blank(source.slice(index, stop));
      index = stop;
    } else if (char === "'" || char === '"') {
      let stop = index + 1;
      while (stop < source.length && source[stop] !== char) {
        stop += source[stop] === '\\' ? 2 : 1;
      }
      out += blank(source.slice(index, stop + 1));
      index = stop + 1;
    } else if (char === '`') {
      frames.push({ template: true, braces: 0 });
      out += ' ';
      index += 1;
    } else if (char === '{') {
      frame.braces += 1;
      out += char;
      index += 1;
    } else if (char === '}' && frame.braces === 0 && frames.length > 1) {
      frames.pop();
      out += ' ';
      index += 1;
    } else {
      if (char === '}') {
        frame.braces -= 1;
      }
      out += char;
      index += 1;
    }
  }
  return out;
}

/** The local names every `import { ... } from '<specifier>'` statement binds. */
function importedNames(source: string, specifier: string): string[] {
  const statements = source.matchAll(
    new RegExp(
      `import\\s*\\{([^}]*)\\}\\s*from\\s*'${specifier.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}'`,
      'gu',
    ),
  );
  return [...statements].flatMap((match) =>
    match[1]
      .split(',')
      .map((part) => part.trim().replace(/^type\s+/u, ''))
      .filter((part) => part !== '')
      .map((part) => part.split(/\s+as\s+/u).pop() ?? part),
  );
}

/** What is wrong with a candidate block, as one message per problem. */
function scanUserGlobalBlock(
  block: string,
  importedFromFsAndChildProcess: readonly string[],
): string[] {
  const code = blankLiteralsAndComments(block);
  const problems: string[] = [];
  const forbidden = new Set([
    ...FORBIDDEN_FS_NAMES,
    ...FORBIDDEN_SPAWN_NAMES,
    ...FORBIDDEN_LOADERS,
    ...importedFromFsAndChildProcess,
  ]);
  for (const match of code.matchAll(/[A-Za-z_$][\w$]*/gu)) {
    if (forbidden.has(match[0])) {
      problems.push(`forbidden identifier ${match[0]}`);
    }
  }
  if (block.includes('fs/promises')) {
    problems.push('fs/promises');
  }
  const declared = new Set(
    [...code.matchAll(/\bfunction\s+([A-Za-z_$][\w$]*)/gu)].map(
      (match) => match[1],
    ),
  );
  // A generic call such as `helper<string>(x)` has type arguments before `(`.
  for (const match of code.matchAll(
    /(?<![.\w$])([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\s*\(/gu,
  )) {
    const name = match[1];
    if (
      !declared.has(name) &&
      !MODULE_FUNCTIONS.includes(name) &&
      !ALLOWED_CALLS.includes(name)
    ) {
      problems.push(`call to ${name}`);
    }
  }
  for (const name of MODULE_FUNCTIONS) {
    if (!new RegExp(`(?<![.\\w$])${name}\\s*\\(`, 'u').test(code)) {
      problems.push(`${name} is never called`);
    }
  }
  return problems;
}

/** A template-literal expression, spelled without a literal dollar-brace. */
const expression = (inner: string): string => `$${'{'}${inner}}`;

test('the scanner blanks comments and literals but keeps template expressions', () => {
  const source = [
    '// rmSync(a)',
    "const a = 'rmSync(b)'; /* rmSync(c) */",
    `const b = \`rmSync(d) ${expression('call(e)')} \\\` ${expression(`\`x ${expression('nested(f)')}\``)}\`;`,
    '',
  ].join('\n');
  const blanked = blankLiteralsAndComments(source);
  assert.equal(blanked.length, source.length);
  assert.equal(blanked.split('\n').length, source.split('\n').length);
  assert.doesNotMatch(blanked, /rmSync/u);
  assert.match(blanked, /call\(e\)/u);
  assert.match(blanked, /nested\(f\)/u);
});

test('structural guard: the user-global block calls only the install, uninstall, and plan functions and no write, removal, spawn, or fs/promises route', () => {
  const source = readFileSync(ONBOARD_SOURCE_PATH, 'utf8');
  assert.equal(source.split(BLOCK_BEGIN).length - 1, 1, 'one begin marker');
  assert.equal(source.split(BLOCK_END).length - 1, 1, 'one end marker');
  const begin = source.indexOf(BLOCK_BEGIN);
  const end = source.indexOf(BLOCK_END);
  assert.ok(begin !== -1 && end > begin, 'the markers are in order');
  const block = source.slice(begin, end);
  assert.ok(block.split('\n').length > 50, 'the block is not empty');

  const imported = [
    ...importedNames(source, 'node:fs'),
    ...importedNames(source, 'node:fs/promises'),
    ...importedNames(source, 'node:child_process'),
  ];
  assert.ok(imported.includes('rmSync'), 'the --import code imports rmSync');
  // A namespace or default import would bind names the list above cannot see.
  assert.doesNotMatch(
    source,
    /import\s+(?:\*\s+as\s+\w+|\w+)(?:\s*,\s*\{[^}]*\})?\s+from\s+'(?:node:)?(?:fs|fs\/promises|child_process)'/u,
    'no namespace or default import of fs, fs/promises, or child_process',
  );
  assert.deepEqual(scanUserGlobalBlock(block, imported), []);
  // The scanner does not understand regular-expression literals, which could
  // hide code behind a phantom string. The block has no division and no
  // literal, so no slash may remain once comments and strings are blanked.
  assert.doesNotMatch(
    blankLiteralsAndComments(block),
    /\//u,
    'no regular-expression literal in the block',
  );

  // The scan covers the marked block only. The parseArgs branches and the
  // runCli dispatch outside it assign fields and call into the block, and the
  // shape of that dispatch is pinned below. The only names bound from the
  // install module are the four it exports for this CLI.
  assert.deepEqual(
    importedNames(source, './user-global-install.mts').sort(),
    [...MODULE_FUNCTIONS, 'prepareDistributionSet'].sort(),
  );
  assert.match(
    source.slice(0, begin) + source.slice(end),
    /if \(args\.installUserGlobal \|\| args\.uninstall\) \{\s*return runUserGlobalCli\(args\);/u,
  );
});

test('structural guard negative controls: each forbidden shape in a block is flagged', () => {
  const clean = [
    'function runIt(): number {',
    '  planInstall({});',
    '  installPayload({});',
    '  planUninstall();',
    '  uninstallPayload();',
    "  // rmSync('x') is only a comment, and 'rm (' is only text",
    '  return 0;',
    '}',
  ].join('\n');
  assert.deepEqual(scanUserGlobalBlock(clean, ['rmSync', 'readFileSync']), []);
  const mutations: [string, string][] = [
    ['rmSync(path);', 'forbidden identifier rmSync'],
    ['fs.rmSync(path);', 'forbidden identifier rmSync'],
    ['writeFile(path, text);', 'forbidden identifier writeFile'],
    ['linkSync(a, b);', 'forbidden identifier linkSync'],
    ['readFileSync(path);', 'forbidden identifier readFileSync'],
    ["spawnSync('npm', ['install']);", 'forbidden identifier spawnSync'],
    ["await import('node:fs/promises');", 'forbidden identifier import'],
    ["require('node:fs');", 'forbidden identifier require'],
    ['somethingElse();', 'call to somethingElse'],
    ['somethingElse<string>(x);', 'call to somethingElse'],
    [`\`${expression('rmSync(path)')}\`;`, 'forbidden identifier rmSync'],
  ];
  for (const [line, expected] of mutations) {
    const mutated = clean.replace('  return 0;', `  ${line}\n  return 0;`);
    assert.ok(
      scanUserGlobalBlock(mutated, ['rmSync', 'readFileSync']).includes(
        expected,
      ),
      `${line} should be flagged as ${expected}`,
    );
  }
  assert.ok(
    scanUserGlobalBlock(
      clean.replace(
        '  return 0;',
        "  const m = 'node:fs/promises';\n  return 0;",
      ),
      [],
    ).includes('fs/promises'),
  );
  assert.ok(
    scanUserGlobalBlock(
      clean.replace('  uninstallPayload();\n', ''),
      [],
    ).includes('uninstallPayload is never called'),
  );
});

test('bin/idd-onboard.mjs --import --force keeps an operator Windows entry and fix-validate value across a real re-import (#5420)', () => {
  const targetRoot = makeFixtureDir();
  execFileSync(process.execPath, [
    BIN_PATH,
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--allow-root',
    tmpdir(),
  ]);
  const configPath = join(targetRoot, '.github', 'idd', 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  config.commands['fix-validate'] = 'npx biome check --write (operator)';
  config.commands['pre-push-validate-windows'] =
    'node scripts/idd-load-gate.mjs && pnpm run check lint (operator)';
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const { status, verdict } = runCliBin([
    '--import',
    '--force',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);
  assert.equal(verdict.written, true);
  assert.equal(verdict.commandRowsNotRestored, undefined);

  const restored = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(
    restored.commands['fix-validate'],
    'npx biome check --write (operator)',
  );
  assert.equal(
    restored.commands['pre-push-validate-windows'],
    'node scripts/idd-load-gate.mjs && pnpm run check lint (operator)',
  );
  // The required rows the operator did not set keep their placeholders.
  assert.match(
    restored.commands['post-fix-validate'],
    /^\{\{[A-Z][A-Z0-9_]*\}\}$/u,
  );
});

test("the restored Windows entry follows a post-fix-validate value with an escaped quote and a $' sequence (#5420)", () => {
  const targetRoot = makeFixtureDir();
  execFileSync(process.execPath, [
    BIN_PATH,
    '--import',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
    '--allow-root',
    tmpdir(),
  ]);
  const configPath = join(targetRoot, '.github', 'idd', 'config.json');
  const config = JSON.parse(readFileSync(configPath, 'utf8'));
  const postFix = 'echo "quoted" $\' done';
  const windows = 'node scripts/idd-load-gate.mjs $& (operator)';
  config.commands['post-fix-validate'] = postFix;
  config.commands['pre-push-validate-windows'] = windows;
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const { status } = runCliBin([
    '--import',
    '--force',
    '--source',
    REPO_ROOT,
    '--target',
    targetRoot,
  ]);
  assert.equal(status, 0);

  const restored = JSON.parse(readFileSync(configPath, 'utf8'));
  assert.equal(restored.commands['post-fix-validate'], postFix);
  assert.equal(restored.commands['pre-push-validate-windows'], windows);
  const keys = Object.keys(restored.commands);
  assert.equal(keys.at(-1), 'pre-push-validate-windows');
  assert.equal(keys.at(-2), 'post-fix-validate');
});

test('restoreExistingCommandsTable inserts the Windows entry after post-fix-validate with its indentation (#5420)', () => {
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  const path = join(root, '.github', 'idd', 'config.json');
  writeFileSync(
    path,
    '{\n  "commands": {\n    "post-fix-validate": "{{POST_FIX_VALIDATE_COMMANDS}}"\n  }\n}\n',
  );
  assert.deepEqual(
    restoreExistingCommandsTable(root, {
      'pre-push-validate-windows': 'echo win',
    }),
    [],
  );
  const restored = JSON.parse(readFileSync(path, 'utf8'));
  assert.deepEqual(Object.keys(restored.commands), [
    'post-fix-validate',
    'pre-push-validate-windows',
  ]);
  assert.equal(restored.commands['pre-push-validate-windows'], 'echo win');
  assert.match(
    readFileSync(path, 'utf8'),
    /\n {4}"pre-push-validate-windows": "echo win"\n/u,
  );
});

test('restoreExistingCommandsTable inserts nothing and reports the Windows entry when post-fix-validate is missing (#5420)', () => {
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  const path = join(root, '.github', 'idd', 'config.json');
  const text =
    '{\n  "commands": {\n    "pre-push-validate": "{{PRE_PUSH_VALIDATE_COMMANDS}}"\n  }\n}\n';
  writeFileSync(path, text);
  assert.deepEqual(
    restoreExistingCommandsTable(root, {
      'pre-push-validate-windows': 'echo win',
    }),
    ['pre-push-validate-windows'],
  );
  assert.equal(readFileSync(path, 'utf8'), text);
});

test('restoreExistingCommandsTable never copies a placeholder Windows value (#5420)', () => {
  const root = makeFixtureDir();
  mkdirSync(join(root, '.github', 'idd'), { recursive: true });
  const path = join(root, '.github', 'idd', 'config.json');
  const text =
    '{\n  "commands": {\n    "post-fix-validate": "{{POST_FIX_VALIDATE_COMMANDS}}"\n  }\n}\n';
  writeFileSync(path, text);
  assert.deepEqual(
    restoreExistingCommandsTable(root, {
      'pre-push-validate-windows': '{{WINDOWS_COMMAND}}',
    }),
    [],
  );
  assert.equal(readFileSync(path, 'utf8'), text);
});

test('distribution inspect prints the selection cause', () => {
  // The inspect service owns the cause (#5550); the CLI must pass it through.
  const cause = { code: 'receipt-absent' } as const;
  const outcome = executeDistributionCli(
    {
      operation: 'inspect',
      targetRoot: '/target/repository',
      sessionId: 'cause-inspect-session',
    },
    distributionServices({
      inspect: ({ sessionId }) => ({
        ...distributionReportFor(sessionId),
        verdict: 'migration-required',
        recovery: 'migrate',
        cause,
      }),
    }),
  );
  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(
    (outcome.output as DistributionSelectionReport).cause,
    cause,
  );
});
