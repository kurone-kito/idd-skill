import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  copyFileSync,
  existsSync,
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
import { createRequire } from 'node:module';
import { devNull, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  type CheckGroup,
  defaultCheckGroups,
  runCheckGroups,
  selectCheckGroups,
} from '../src/scripts/check-project.mts';

const REPO_ROOT = resolve(fileURLToPath(new URL('..', import.meta.url)));

// A scratch directory whose name contains a space, so every fixture run also
// proves the process invocation survives a space in the path.
function scratchDirectory(): string {
  return mkdtempSync(join(tmpdir(), 'check project fixture '));
}

function writeScript(dir: string, name: string, body: string): string {
  const path = join(dir, name);
  writeFileSync(path, body);
  return path;
}

function silentLog(): (line: string) => void {
  return () => undefined;
}

test('all groups passing runs every group in order and exits 0', (t) => {
  const dir = scratchDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'order.log');
  const record = writeScript(
    dir,
    'record.mjs',
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n');\n`,
  );
  const step = (label: string) => ({
    label,
    command: process.execPath,
    args: [record, label],
  });
  const groups: CheckGroup[] = [
    { id: 'a', commands: [step('a1'), step('a2')] },
    { id: 'b', commands: [step('b1')] },
    { id: 'c', commands: [step('c1')] },
  ];

  const outcome = runCheckGroups(groups, { log: silentLog() });

  assert.equal(outcome.exitCode, 0);
  assert.deepEqual(readFileSync(log, 'utf8').trim().split('\n'), [
    'a1',
    'a2',
    'b1',
    'c1',
  ]);
  assert.deepEqual(
    outcome.results.map((result) => result.status),
    ['passed', 'passed', 'passed'],
  );
});

test('a failing group exits nonzero and the later independent groups still run', (t) => {
  const dir = scratchDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'order.log');
  const record = writeScript(
    dir,
    'record.mjs',
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n');\n`,
  );
  const failing = writeScript(dir, 'fail.mjs', 'process.exit(3);\n');
  const groups: CheckGroup[] = [
    {
      id: 'lint',
      commands: [
        { label: 'broken', command: process.execPath, args: [failing] },
      ],
    },
    {
      id: 'test',
      commands: [
        { label: 'suite', command: process.execPath, args: [record, 'test'] },
      ],
    },
  ];

  const outcome = runCheckGroups(groups, { log: silentLog() });

  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.results[0]?.status, 'failed');
  assert.deepEqual(outcome.results[0]?.failedLabels, ['broken']);
  assert.equal(outcome.results[1]?.status, 'passed');
  assert.equal(readFileSync(log, 'utf8').trim(), 'test');
});

test('an unavailable prerequisite skips its group with the reason and exits nonzero', (t) => {
  const dir = scratchDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const log = join(dir, 'order.log');
  const record = writeScript(
    dir,
    'record.mjs',
    `import { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(log)}, process.argv[2] + '\\n');\n`,
  );
  const groups: CheckGroup[] = [
    {
      id: 'typecheck',
      prerequisite: () => 'pnpm entry point unavailable',
      commands: [
        { label: 'tsc', command: process.execPath, args: [record, 'tsc'] },
      ],
    },
    {
      id: 'build:check',
      commands: [
        {
          label: 'artifacts',
          command: process.execPath,
          args: [record, 'build'],
        },
      ],
    },
  ];

  const outcome = runCheckGroups(groups, { log: silentLog() });

  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.results[0]?.status, 'skipped');
  assert.equal(outcome.results[0]?.reason, 'pnpm entry point unavailable');
  assert.equal(outcome.results[1]?.status, 'passed');
  assert.equal(readFileSync(log, 'utf8').trim(), 'build');
});

test('the summary names each group with its status, its skip reason, and its failed checks', () => {
  const lines: string[] = [];
  const groups: CheckGroup[] = [
    {
      id: 'lint',
      commands: [
        {
          label: 'biome',
          command: process.execPath,
          args: ['-e', 'process.exit(2)'],
        },
      ],
    },
    {
      id: 'typecheck',
      prerequisite: () => 'pnpm entry point unavailable',
      commands: [],
    },
    {
      id: 'audit',
      commands: [
        {
          label: 'docs',
          command: process.execPath,
          args: ['-e', 'process.exit(0)'],
        },
      ],
    },
  ];

  const outcome = runCheckGroups(groups, {
    log: (line) => {
      lines.push(line);
    },
  });

  assert.equal(outcome.exitCode, 1);
  const summaryStart = lines.indexOf('summary:');
  assert.notEqual(summaryStart, -1);
  assert.deepEqual(lines.slice(summaryStart + 1), [
    '  lint: failed (biome)',
    '  typecheck: skipped (pnpm entry point unavailable)',
    '  audit: passed',
  ]);
});

test('a spawn failure is a failure, never a pass', () => {
  const groups: CheckGroup[] = [
    {
      id: 'lint',
      commands: [
        {
          label: 'missing',
          command: join(tmpdir(), 'check-project-no-such-binary'),
          args: [],
        },
      ],
    },
  ];

  const outcome = runCheckGroups(groups, { log: silentLog() });

  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.results[0]?.status, 'failed');
});

test('a command terminated by a signal is a failure, never a pass', (t) => {
  const dir = scratchDirectory();
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const killer = writeScript(
    dir,
    'terminate.mjs',
    'process.kill(process.pid, "SIGTERM");\nsetTimeout(() => {}, 5000);\n',
  );
  const groups: CheckGroup[] = [
    {
      id: 'audit',
      commands: [
        { label: 'signalled', command: process.execPath, args: [killer] },
      ],
    },
  ];

  const outcome = runCheckGroups(groups, { log: silentLog() });

  assert.equal(outcome.exitCode, 1);
  assert.equal(outcome.results[0]?.status, 'failed');
});

test('the default groups run in the fixed order, each exactly once', () => {
  const groups = defaultCheckGroups('/fixture/pnpm.cjs');
  assert.deepEqual(
    groups.map((group) => group.id),
    ['lint', 'typecheck', 'build:check', 'test', 'audit'],
  );
});

test('the build:check group runs the canonical sources, not the generated copies', () => {
  const build = defaultCheckGroups(undefined).find(
    (group) => group.id === 'build:check',
  );
  assert.ok(build);
  for (const command of build.commands) {
    const script = command.args[0] ?? '';
    assert.match(script, /^src\/scripts\/check-[a-z-]+\.mts$/);
  }
});

test('no default command writes, fixes, or applies anything', () => {
  for (const group of defaultCheckGroups('/fixture/pnpm.cjs')) {
    for (const command of group.commands) {
      for (const arg of command.args) {
        assert.doesNotMatch(arg, /^--(write|fix|apply|update)$/);
      }
    }
  }
});

test('no default command reaches the check or lint aliases, so there is no cycle', () => {
  for (const group of defaultCheckGroups('/fixture/pnpm.cjs')) {
    for (const command of group.commands) {
      const scriptRun = command.args.at(-1) ?? '';
      assert.notEqual(scriptRun, 'check');
      assert.notEqual(scriptRun, 'lint');
      assert.notEqual(scriptRun, 'lint:minimum');
    }
  }
});

// ---------------------------------------------------------------------------
// #5180: the lint group never runs a test command. Until e79b0efef (#3756) the
// lint script ran the test suite, and nothing stops a test command from being
// added to the group again, directly or through a package script entry. The
// rule and its fixtures live here, so no source file changes.
// ---------------------------------------------------------------------------

type PackageScripts = Readonly<Record<string, string>>;

/**
 * Whether one command line, split into arguments, runs tests. The rule fails
 * closed: a test file named anywhere in the arguments counts, so a lint command
 * that merely names one fails loudly and the rule can be refined then, while a
 * test file handed to some other runner could never pass silently.
 */
function isTestCommand(args: readonly string[]): boolean {
  const last = args.at(-1) ?? '';
  return (
    last === 'test' ||
    last.startsWith('test:') ||
    args.some(
      (arg) =>
        arg === '--test' ||
        arg.startsWith('--test-') ||
        arg.includes('.test.mts'),
    )
  );
}

const PACKAGE_MANAGER = /^(?:pnpm|npm|yarn)(?:\.[cm]?js)?$/u;

/**
 * The package script that `<package manager> run <name>` runs, found in the
 * executable and its arguments, or `undefined` when the command runs none. A
 * `run` token that no package manager precedes, such as an argument of an
 * ordinary node script, names no script.
 */
function packageScriptOf(
  command: string,
  args: readonly string[],
): string | undefined {
  const tokens = [command, ...args];
  const manager = tokens.findIndex((token) =>
    PACKAGE_MANAGER.test(basename(token)),
  );
  if (manager < 0) {
    return undefined;
  }
  const [verb, name] = tokens.slice(manager + 1);
  return verb === 'run' || verb === 'run-script' ? name : undefined;
}

/**
 * Whether the command runs tests, or runs a package script whose body does.
 * A body is split into its simple commands, and a `run <name>` inside it is
 * followed once, so a chained or nested script entry is checked too. Only the
 * `run <name>` form names a script; the group's commands use no other form.
 */
function runsTestCommand(
  command: string,
  args: readonly string[],
  scripts: PackageScripts,
  seen: Set<string> = new Set(),
): boolean {
  if (isTestCommand(args)) {
    return true;
  }
  const name = packageScriptOf(command, args);
  if (name === undefined || seen.has(name) || !Object.hasOwn(scripts, name)) {
    return false;
  }
  seen.add(name);
  return scripts[name].split(/&&|\|\||[;|]/u).some((part) => {
    const [executable = '', ...rest] = part.trim().split(/\s+/u);
    return runsTestCommand(executable, rest, scripts, seen);
  });
}

/** The label of each command in the group that runs tests, once each. */
function commandsRunningTests(
  group: CheckGroup,
  scripts: PackageScripts,
): string[] {
  return group.commands
    .filter((entry) => runsTestCommand(entry.command, entry.args, scripts))
    .map((entry) => entry.label);
}

test('the lint group never runs a test command, directly or through a package script (#5180)', () => {
  const scripts = JSON.parse(
    readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
  ).scripts as PackageScripts;
  // Both spawn shapes: pnpm's entry point run under node, and a native pnpm.
  for (const execPath of ['/fixture/pnpm.cjs', '/fixture/pnpm']) {
    const lint = defaultCheckGroups(execPath).find(
      (group) => group.id === 'lint',
    );
    assert.ok(lint);
    assert.deepEqual(commandsRunningTests(lint, scripts), []);
  }

  // The rule must report a test command, or the check above passes on a rule
  // that never reports anything.
  const direct: CheckGroup = {
    id: 'lint',
    commands: [
      {
        label: 'pnpm run test:scripts',
        command: '/fixture/pnpm',
        args: ['run', 'test:scripts'],
      },
    ],
  };
  assert.deepEqual(commandsRunningTests(direct, scripts), [
    'pnpm run test:scripts',
  ]);

  // A test command behind two script entries is reported through the bodies,
  // for both spawn shapes. The plain script and the self-referencing script are
  // clean, and a `run` or `--run` argument of an ordinary node script names no
  // package script, even when a script of that name would run tests.
  const fixtureScripts: PackageScripts = {
    'lint:slow': 'pnpm run lint:inner',
    'lint:inner': 'node scripts/x.mjs && node --test tests/a.test.mts',
    'lint:fast': 'node scripts/x.mjs',
    'lint:loop': 'pnpm run lint:loop',
  };
  const nested: CheckGroup = {
    id: 'lint',
    commands: [
      {
        label: 'native pnpm run lint:slow',
        command: '/fixture/pnpm',
        args: ['run', 'lint:slow'],
      },
      {
        label: 'node pnpm.cjs run lint:slow',
        command: '/fixture/node',
        args: ['/fixture/pnpm.cjs', 'run', 'lint:slow'],
      },
      {
        label: 'native pnpm run lint:fast',
        command: '/fixture/pnpm',
        args: ['run', 'lint:fast'],
      },
      {
        label: 'native pnpm run lint:loop',
        command: '/fixture/pnpm',
        args: ['run', 'lint:loop'],
      },
      {
        label: 'node checker.mjs run lint:slow',
        command: '/fixture/node',
        args: ['checker.mjs', 'run', 'lint:slow'],
      },
      {
        label: 'node checker.mjs --run lint:slow',
        command: '/fixture/node',
        args: ['checker.mjs', '--run', 'lint:slow'],
      },
    ],
  };
  assert.deepEqual(commandsRunningTests(nested, fixtureScripts), [
    'native pnpm run lint:slow',
    'node pnpm.cjs run lint:slow',
  ]);
});

test('a group that needs pnpm is skipped when npm_execpath is absent', () => {
  const lint = defaultCheckGroups(undefined).find(
    (group) => group.id === 'lint',
  );
  assert.ok(lint?.prerequisite);
  assert.match(lint.prerequisite() ?? '', /npm_execpath/);
});

test('selecting groups keeps the fixed order and rejects unknown names', () => {
  const all = defaultCheckGroups('/fixture/pnpm.cjs');
  const picked = selectCheckGroups(all, ['audit', 'lint']);
  assert.ok(Array.isArray(picked));
  assert.deepEqual(
    picked.map((group) => group.id),
    ['lint', 'audit'],
  );
  const everything = selectCheckGroups(all, []);
  assert.ok(Array.isArray(everything));
  assert.deepEqual(
    everything.map((group) => group.id),
    all.map((group) => group.id),
  );
  assert.match(
    String(selectCheckGroups(all, ['nonesuch'])),
    /unknown group "nonesuch"/,
  );
});

test('a native pnpm executable is spawned directly, never run under node (#3756)', () => {
  const native = defaultCheckGroups('/usr/local/bin/pnpm').find(
    (group) => group.id === 'lint',
  );
  assert.ok(native);
  assert.equal(native.prerequisite?.(), null);
  assert.equal(native.commands[0]?.command, '/usr/local/bin/pnpm');
  assert.equal(native.commands[0]?.args[0], 'exec');
});

test('a Windows pnpm shim is refused with a reason instead of being spawned (#3756)', () => {
  const shim = defaultCheckGroups('C:\\pnpm\\pnpm.cmd').find(
    (group) => group.id === 'typecheck',
  );
  assert.ok(shim);
  assert.match(shim.prerequisite?.() ?? '', /Windows shim/);
});

test('the package scripts wire check, lint:minimum, and lint to the canonical runner (#3756)', () => {
  const scripts = JSON.parse(
    readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'),
  ).scripts as Record<string, string>;
  assert.equal(scripts.check, 'node src/scripts/check-project.mts');
  assert.equal(scripts['lint:minimum'], 'pnpm run check');
  assert.equal(scripts.lint, 'node src/scripts/check-project.mts lint');
  assert.equal(scripts.test, 'node src/scripts/check-project.mts test');
  assert.equal(scripts.audit, 'node src/scripts/check-project.mts audit');
  // The doctor is a standalone diagnosis, kept outside the aggregate check.
  assert.equal(
    scripts['doctor:github'],
    'node scripts/idd-doctor.mjs --cleanup-backlog-window-days 1',
  );
  for (const group of defaultCheckGroups('/fixture/pnpm.cjs')) {
    for (const command of group.commands) {
      assert.ok(
        !command.args.some((arg) => arg.includes('idd-doctor')),
        `group ${group.id} must not run the doctor`,
      );
    }
  }
  assert.equal(
    scripts['test:scripts'],
    'node --test --test-concurrency=8 --import ./tests/isolate-state.mts tests/*.test.mts',
  );
});

// ---------------------------------------------------------------------------
// #3987: a tampered committed runner copy is reported as drift, and neither
// entry point runs it. Each run gets a fresh scratch repository with real git
// and real pnpm. Its node_modules is a real directory of links to the
// checkout's packages, so pnpm writes inside the scratch tree and never through
// to this checkout. Skipped when the tools are absent (the bare-node lane), and
// on win32 under issue #5392 (see WIN32_CONFIG_DEPENDENCY_SKIP).
// ---------------------------------------------------------------------------

const requireFromHere = createRequire(import.meta.url);
function toolsInstalledForScratch(): boolean {
  try {
    requireFromHere.resolve('typescript/package.json');
    requireFromHere.resolve('@biomejs/biome/package.json');
    return true;
  } catch {
    return false;
  }
}
const SCRATCH_SKIP = toolsInstalledForScratch()
  ? false
  : 'typescript and @biomejs/biome are not installed (bare-node lane)';

// #5392: on win32, pnpm fails its updateConfig hook for a config-dependency in
// the scratch repository (the ENOENT under node_modules/.pnpm-config), so the
// #3987 test below is skipped there. The space-in-path test after it keeps the
// space case running on win32 without a config-dependency layout.
const WIN32_CONFIG_DEPENDENCY_SKIP =
  process.platform === 'win32'
    ? 'win32: pnpm fails its updateConfig hook for a config-dependency in a scratch repository (issue #5392)'
    : false;

const RUN_TIMEOUT_MS = 600_000;
const GIT_NULL_DEVICE = process.platform === 'win32' ? 'NUL' : devNull;

/** The environment for every scratch process: no inherited GIT_* state. */
function scratchEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith('GIT_')) {
      delete env[key];
    }
  }
  env.GIT_CONFIG_GLOBAL = GIT_NULL_DEVICE;
  env.GIT_CONFIG_SYSTEM = GIT_NULL_DEVICE;
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function scratchGit(root: string, ...args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=fixture',
      '-c',
      'user.email=fixture@example.invalid',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd: root, encoding: 'utf8', env: scratchEnv() },
  );
}

/** The copy the committed path would hold, written to a sentinel when run. */
function tamperedRunner(sentinel: string): string {
  return `// Tampered for kurone-kito/idd-skill#3987: writes a sentinel when run.
import { writeFileSync } from 'node:fs';
writeFileSync(${JSON.stringify(sentinel)}, 'ran\\n');
`;
}

// Windows cannot create directory symlinks without a privilege that some
// accounts lack, so directory targets are junctions there (absolute targets).
const DIRECTORY_LINK = process.platform === 'win32' ? 'junction' : 'dir';

// Directories are linked. Regular files are copied, because a file symlink
// needs the same Windows privilege the junction avoids (for example
// node_modules/.modules.yaml).
function linkOrCopy(source: string, destination: string): void {
  if (statSync(source).isDirectory()) {
    symlinkSync(source, destination, DIRECTORY_LINK);
  } else {
    copyFileSync(source, destination);
  }
}

/** Link each top-level package of this checkout into a real directory. */
function linkDependencies(root: string): void {
  const source = join(REPO_ROOT, 'node_modules');
  const target = join(root, 'node_modules');
  mkdirSync(target);
  for (const entry of readdirSync(source)) {
    if (entry === '.bin' || entry === '.pnpm') {
      continue;
    }
    const real = realpathSync(join(source, entry));
    if (entry.startsWith('@')) {
      mkdirSync(join(target, entry));
      for (const inner of readdirSync(real)) {
        linkOrCopy(realpathSync(join(real, inner)), join(target, entry, inner));
      }
    } else {
      linkOrCopy(real, join(target, entry));
    }
  }
}

/**
 * A digest of the checkout's dependency layout and lockfile: each top-level
 * entry, its link target, and the entries of each scope. A scratch run that
 * rewrites a link or the lockfile changes the digest.
 */
function checkoutFingerprint(): string {
  const describe = (dir: string): Record<string, string> => {
    const out: Record<string, string> = {};
    for (const entry of readdirSync(dir).sort()) {
      const path = join(dir, entry);
      const stat = lstatSync(path);
      out[entry] = stat.isSymbolicLink()
        ? `link:${readlinkSync(path)}`
        : stat.isDirectory()
          ? 'dir'
          : 'file';
    }
    return out;
  };
  const modules = join(REPO_ROOT, 'node_modules');
  const scoped: Record<string, Record<string, string>> = {};
  const top = describe(modules);
  for (const entry of Object.keys(top)) {
    if (entry.startsWith('@') && top[entry] === 'dir') {
      scoped[entry] = describe(join(modules, entry));
    }
  }
  const lock = createHash('sha256')
    .update(readFileSync(join(REPO_ROOT, 'pnpm-lock.yaml')))
    .digest('hex');
  return JSON.stringify({ top, scoped, lock });
}

/** A scratch repository of this checkout's tracked files, minus tests/. */
function buildScratchRepository(parent: string, sentinel: string): string {
  const root = join(parent, 'scratch repo');
  mkdirSync(root, { recursive: true });
  const tracked = execFileSync('git', ['ls-files', '-z'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    env: scratchEnv(),
  })
    .split('\0')
    .filter((path) => path !== '' && !path.startsWith('tests/'));
  for (const path of tracked) {
    const target = join(root, path);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(REPO_ROOT, path), target);
  }
  scratchGit(root, 'init', '-q');
  scratchGit(root, 'add', '-A');
  scratchGit(root, 'commit', '-q', '-m', 'fixture');
  writeFileSync(
    join(root, 'scripts/check-project.mjs'),
    tamperedRunner(sentinel),
  );
  scratchGit(root, 'add', '-A');
  scratchGit(root, 'commit', '-q', '-m', 'tamper');
  linkDependencies(root);
  return root;
}

test('a tampered committed runner copy is reported as drift, and neither check nor lint:minimum runs it (#3987)', {
  skip: SCRATCH_SKIP || WIN32_CONFIG_DEPENDENCY_SKIP,
  timeout: 2 * RUN_TIMEOUT_MS + 300_000,
}, (t) => {
  const probe = spawnSync('pnpm', ['--version'], {
    encoding: 'utf8',
    env: scratchEnv(),
  });
  assert.equal(
    probe.status,
    0,
    `pnpm must be spawnable when the tools are installed: ${probe.error?.message ?? probe.stderr}`,
  );
  const parent = mkdtempSync(join(tmpdir(), 'check project scratch '));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const before = checkoutFingerprint();

  // Positive control: running the sentinel-writing copy directly writes the
  // sentinel, so the absence check below can fail.
  const control = join(parent, 'control');
  mkdirSync(control);
  const controlRunner = join(control, 'runner.mjs');
  writeFileSync(controlRunner, tamperedRunner(join(control, 'sentinel')));
  assert.equal(spawnSync(process.execPath, [controlRunner]).status, 0);
  assert.equal(existsSync(join(control, 'sentinel')), true);

  for (const entry of ['check', 'lint:minimum']) {
    const run = join(parent, `run ${entry.replace(':', '-')}`);
    mkdirSync(run);
    const sentinel = join(run, 'sentinel');
    const root = buildScratchRepository(run, sentinel);
    const result = spawnSync('pnpm', ['run', entry], {
      cwd: root,
      encoding: 'utf8',
      env: scratchEnv(),
      timeout: RUN_TIMEOUT_MS,
    });
    assert.equal(result.error, undefined, `pnpm run ${entry} must start`);
    assert.equal(
      result.signal,
      null,
      `pnpm run ${entry} must finish within its time bound`,
    );
    assert.notEqual(result.status, 0, `pnpm run ${entry} must fail on drift`);
    assert.match(
      result.stderr,
      /scripts\/check-project\.mjs: \[drift\]/,
      `pnpm run ${entry} must report the drift line on stderr`,
    );
    assert.equal(
      existsSync(sentinel),
      false,
      `pnpm run ${entry} must not run the committed copy`,
    );
    assert.equal(
      existsSync(join(root, 'tests')),
      false,
      'no tests/ file is copied',
    );
    assert.equal(scratchGit(root, 'rev-list', '--count', 'HEAD').trim(), '2');
  }
  assert.equal(
    checkoutFingerprint(),
    before,
    "the scratch runs leave the checkout's dependency links and lockfile unchanged",
  );
});

// #5392: a path that contains a space runs pnpm without a config-dependency
// layout. This is the space case split out of the #3987 test. It runs on win32
// and wherever the scratch tools are installed. The pnpm it starts is whichever
// binary PATH resolves (mise's latest on the recorded win32 host), not the
// repository's packageManager pin.
test('a path that contains a space runs pnpm without a config-dependency layout (issue #5392)', {
  skip: SCRATCH_SKIP,
  timeout: RUN_TIMEOUT_MS,
}, (t) => {
  const parent = mkdtempSync(join(tmpdir(), 'check project scratch '));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const probe = join(parent, 'probe project');
  mkdirSync(probe);
  writeFileSync(
    join(probe, 'package.json'),
    `${JSON.stringify({ name: 'space-path-probe', private: true, scripts: { probe: 'node -v' } }, null, 2)}\n`,
  );
  const result = spawnSync('pnpm', ['run', 'probe'], {
    cwd: probe,
    encoding: 'utf8',
    env: scratchEnv(),
    timeout: RUN_TIMEOUT_MS,
  });
  assert.equal(result.error, undefined, 'pnpm run probe must start');
  assert.equal(
    result.signal,
    null,
    'pnpm run probe must finish within its time bound',
  );
  assert.equal(
    result.status,
    0,
    `pnpm run probe must exit 0: ${result.stderr}`,
  );
  assert.match(
    result.stdout,
    /^v\d+\./m,
    'the probe script must print the node version',
  );
});
