import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import type {
  DistributionRoutingResult,
  DistributionSelectionReport,
} from '../src/scripts/distribution-selection.mts';
import {
  checkRepositoryInstructions,
  computeActivation,
  computeActivationForSession,
  resolveInstalledPayloadRoot,
} from '../src/scripts/idd-activation.mts';
import { writeReceipt } from '../src/scripts/user-global-receipt.mts';

const REPO_ROOT = fileURLToPath(new URL('../', import.meta.url));
const ENTRY_PATH = join(REPO_ROOT, 'idd-template/user-global/entry.md');
// 1240 is the entry budget the maintainer approved for #5227: the off-PATH
// fallbacks now carry --session-id, which the 1200-byte limit could not hold.
const ENTRY_LIMIT_BYTES = 1240;

function sandbox(): {
  root: string;
  home: string;
  env: NodeJS.ProcessEnv;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'idd-activation-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  return {
    root,
    home,
    env: {
      HOME: home,
      XDG_CONFIG_HOME: join(root, 'config'),
      XDG_DATA_HOME: join(root, 'data'),
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

function makeRepo(dir: string): string {
  mkdirSync(dir, { recursive: true });
  git(dir, ['init', '--quiet']);
  git(dir, ['commit', '--allow-empty', '--quiet', '-m', 'init']);
  return realpathSync(dir);
}

function writeFile(path: string, contents: string): void {
  mkdirSync(join(path, '..'), { recursive: true });
  writeFileSync(path, contents);
}

function installPayload(env: NodeJS.ProcessEnv): void {
  writeFile(
    join(
      env.XDG_DATA_HOME as string,
      'idd-skill',
      'current',
      '.github/instructions/idd-overview-core.instructions.md',
    ),
    '# core\n',
  );
}

function writeUserGlobal(env: NodeJS.ProcessEnv, document: unknown): void {
  const dir = join(env.XDG_CONFIG_HOME as string, 'idd-skill');
  writeFile(join(dir, 'config.json'), JSON.stringify(document));
}

function listTree(dir: string): string[] {
  const entries: string[] = [];
  const visit = (current: string): void => {
    for (const name of readdirSync(current).sort()) {
      // git writes its own bookkeeping, such as maintenance locks, from
      // background processes, so the snapshot covers working files only.
      if (name === '.git') continue;
      const path = join(current, name);
      entries.push(path.slice(dir.length));
      if (statSync(path).isDirectory()) visit(path);
    }
  };
  visit(dir);
  return entries;
}

function fakeRouting(
  overrides: Partial<DistributionSelectionReport> = {},
  route: DistributionRoutingResult['route'] = 'prepared-set',
  instructionsRoot = '/prepared/idd-template',
): DistributionRoutingResult {
  return {
    report: {
      schemaVersion: 1,
      repository: 'acme/app',
      session: { id: 'session-one', binding: 'bound' },
      verdict: 'session-bound',
      selected: { sourceCommit: 'a'.repeat(40), components: {} },
      previousVerifiedSet: null,
      packageVersion: null,
      preparation: 'prepared',
      compatibility: 'compatible',
      source: 'global-current',
      recovery: 'none',
      receipt: { status: 'verified' },
      mutation: 'none',
      ...overrides,
    },
    route,
    instructionsRoot: route === 'none' ? null : instructionsRoot,
    bindBlocker: null,
  };
}

test('payload root prefers a qualified XDG_DATA_HOME', () => {
  assert.equal(
    resolveInstalledPayloadRoot({
      env: {
        XDG_DATA_HOME: resolve('activation-xdg-data'),
        HOME: resolve('activation-home'),
      },
    }),
    join(resolve('activation-xdg-data'), 'idd-skill', 'current'),
  );
});

test('payload root falls back to HOME when XDG_DATA_HOME is unset', () => {
  assert.equal(
    resolveInstalledPayloadRoot({ env: { HOME: resolve('activation-home') } }),
    join(resolve('activation-home'), '.local', 'share', 'idd-skill', 'current'),
  );
});

test('payload root ignores a relative XDG_DATA_HOME', () => {
  assert.equal(
    resolveInstalledPayloadRoot({
      env: { XDG_DATA_HOME: 'relative/data', HOME: resolve('activation-home') },
    }),
    join(resolve('activation-home'), '.local', 'share', 'idd-skill', 'current'),
  );
});

test('payload root is undefined when no qualified root exists', () => {
  assert.equal(resolveInstalledPayloadRoot({ env: {} }), undefined);
});

test('a directory outside Git stays inactive', () => {
  const box = sandbox();
  try {
    const dir = join(box.root, 'plain');
    mkdirSync(dir);
    const result = computeActivation({ cwd: dir, env: box.env });
    assert.equal(result.active, false);
    assert.equal(result.reason, 'not-a-git-work-tree');
    assert.equal(result.tier, 'none');
    assert.equal(result.instructionsRoot, null);
  } finally {
    box.cleanup();
  }
});

test('a repository with its own instruction files is repository-local', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(
      join(repo, '.github/instructions/idd-overview-core.instructions.md'),
      '# core\n',
    );
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.deepEqual(result, {
      active: true,
      tier: 'repository-local',
      instructionsRoot: repo,
      reason: 'repository-instruction-files',
    });
  } finally {
    box.cleanup();
  }
});

test('session activation opens only the selected route after binding', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(
      join(repo, '.github/instructions/idd-overview-core.instructions.md'),
      '# core\n',
    );
    const result = computeActivationForSession({
      cwd: repo,
      env: box.env,
      sessionId: 'session-one',
      inspectRouting: () => fakeRouting({}, 'repository-local', repo),
    });
    assert.equal(result.active, true);
    assert.equal(result.selection?.status, 'ready');
    assert.equal(result.instructionsRoot, repo);
  } finally {
    box.cleanup();
  }
});

test('an unbound selected set requires explicit binding before opening', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    const result = computeActivationForSession({
      cwd: repo,
      env: box.env,
      sessionId: 'session-one',
      inspectRouting: () =>
        fakeRouting({
          session: { id: 'session-one', binding: 'unbound' },
          verdict: 'coherent-candidate',
        }),
    });
    assert.equal(result.active, true);
    assert.equal(result.selection?.status, 'binding-required');
    assert.equal(result.instructionsRoot, null);
  } finally {
    box.cleanup();
  }
});

const UNBOUND_CANDIDATE: Partial<DistributionSelectionReport> = {
  session: { id: 'session-one', binding: 'unbound' },
  verdict: 'pin-preserved',
  source: 'repository-pin',
};

test('activation reports not-ready with migrate when bind needs a receipt-owned current', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    const routing: DistributionRoutingResult = {
      ...fakeRouting(UNBOUND_CANDIDATE),
      bindBlocker: 'bind-needs-receipt-owned-current',
    };
    const result = computeActivationForSession({
      cwd: repo,
      env: box.env,
      sessionId: 'session-one',
      inspectRouting: () => routing,
    });
    assert.equal(result.active, true);
    assert.equal(result.instructionsRoot, null);
    assert.equal(result.selection?.status, 'not-ready');
    assert.equal(result.selection?.recovery, 'migrate');
    assert.equal(result.selection?.reason, 'bind-needs-receipt-owned-current');
    assert.deepEqual(result.selection?.report, routing.report);
  } finally {
    box.cleanup();
  }
});

test('activation reports not-ready without a recovery when bind needs a repository identity', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    const routing: DistributionRoutingResult = {
      ...fakeRouting({ ...UNBOUND_CANDIDATE, verdict: 'coherent-candidate' }),
      bindBlocker: 'bind-needs-repository-identity',
    };
    const result = computeActivationForSession({
      cwd: repo,
      env: box.env,
      sessionId: 'session-one',
      inspectRouting: () => routing,
    });
    assert.equal(result.active, true);
    assert.equal(result.instructionsRoot, null);
    assert.equal(result.selection?.status, 'not-ready');
    assert.equal(result.selection?.recovery, 'none');
    assert.equal(result.selection?.reason, 'bind-needs-repository-identity');
    assert.deepEqual(result.selection?.report, routing.report);
  } finally {
    box.cleanup();
  }
});

test('an injected routing without a bind blocker never reports binding-required', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    const routing = fakeRouting(
      UNBOUND_CANDIDATE,
    ) as Partial<DistributionRoutingResult>;
    delete routing.bindBlocker;
    const result = computeActivationForSession({
      cwd: repo,
      env: box.env,
      sessionId: 'session-one',
      inspectRouting: () => routing as DistributionRoutingResult,
    });
    assert.equal(result.instructionsRoot, null);
    assert.equal(result.selection?.status, 'not-ready');
    assert.equal(result.selection?.recovery, 'none');
    assert.equal(result.selection?.reason, 'pin-preserved');
  } finally {
    box.cleanup();
  }
});

test('an active policy with non-ready selection stays active and has no root', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    const result = computeActivationForSession({
      cwd: repo,
      env: box.env,
      sessionId: 'session-one',
      inspectRouting: () =>
        fakeRouting(
          {
            session: { id: 'session-one', binding: 'unbound' },
            verdict: 'preparation-missing',
            selected: null,
            preparation: 'preparation-missing',
            compatibility: 'unknown',
            recovery: 'prepare',
          },
          'none',
        ),
    });
    assert.equal(result.active, true);
    assert.equal(result.selection?.status, 'not-ready');
    assert.equal(result.selection?.recovery, 'prepare');
    assert.equal(result.instructionsRoot, null);
  } finally {
    box.cleanup();
  }
});

test('a missing stable session ID stops active routing without inspecting', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    let inspected = false;
    const result = computeActivationForSession({
      cwd: repo,
      env: box.env,
      inspectRouting: () => {
        inspected = true;
        return fakeRouting();
      },
    });
    assert.equal(result.active, true);
    assert.equal(result.selection?.status, 'not-ready');
    assert.equal(result.selection?.reason, 'session-id-required');
    assert.equal(result.instructionsRoot, null);
    assert.equal(inspected, false);
  } finally {
    box.cleanup();
  }
});

test('a linked worktree uses its own instruction files as the root', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    const linked = join(box.root, 'repo-linked');
    git(repo, ['worktree', 'add', '--quiet', linked]);
    writeFile(
      join(linked, '.github/instructions/idd-overview-core.instructions.md'),
      '# core\n',
    );
    const result = computeActivation({
      cwd: linked,
      env: box.env,
    });
    assert.equal(result.tier, 'repository-local');
    assert.equal(result.instructionsRoot, realpathSync(linked));
  } finally {
    box.cleanup();
  }
});

test('a repository with only a policy document is a minimal import', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    installPayload(box.env);
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.deepEqual(result, {
      active: true,
      tier: 'repository-local',
      instructionsRoot: join(
        box.env.XDG_DATA_HOME as string,
        'idd-skill',
        'current',
      ),
      reason: 'repository-policy-minimal-import',
    });
  } finally {
    box.cleanup();
  }
});

test('a policy-only repository fails closed when no payload root resolves', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    const result = computeActivation({ cwd: repo, env: {} });
    assert.equal(result.active, false);
    assert.equal(result.reason, 'payload-root-unresolved');
  } finally {
    box.cleanup();
  }
});

test('a repository with instruction files and a matching override resolves to repository-local', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(
      join(repo, '.github/instructions/idd-overview-core.instructions.md'),
      '# core\n',
    );
    writeUserGlobal(box.env, {
      overrides: [
        { match: { path: basename(repo) }, config: { issueScope: 'roadmap' } },
      ],
    });
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.tier, 'repository-local');
    assert.equal(result.instructionsRoot, repo);
  } finally {
    box.cleanup();
  }
});

test('a matching user-global override activates with the installed payload', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    installPayload(box.env);
    writeUserGlobal(box.env, {
      overrides: [
        { match: { path: basename(repo) }, config: { issueScope: 'roadmap' } },
      ],
    });
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.deepEqual(result, {
      active: true,
      tier: 'user-global-override',
      instructionsRoot: join(
        box.env.XDG_DATA_HOME as string,
        'idd-skill',
        'current',
      ),
      reason: 'user-global-override-match',
    });
  } finally {
    box.cleanup();
  }
});

test('a user-global document with no matching override stays inactive', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeUserGlobal(box.env, {
      overrides: [
        {
          match: { path: 'somewhere-else' },
          config: { issueScope: 'roadmap' },
        },
      ],
    });
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.active, false);
    assert.equal(result.reason, 'no-activation-rule');
  } finally {
    box.cleanup();
  }
});

test('a bare user-global document never activates by itself', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeUserGlobal(box.env, { issueScope: 'roadmap' });
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.active, false);
    assert.equal(result.reason, 'no-activation-rule');
  } finally {
    box.cleanup();
  }
});

test('activation runs with HOME unset and writes nothing', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(
      join(repo, '.github/instructions/idd-overview-core.instructions.md'),
      '# core\n',
    );
    const before = listTree(box.root);
    const result = computeActivation({ cwd: repo, env: {} });
    assert.equal(result.tier, 'repository-local');
    assert.deepEqual(listTree(box.root), before);
  } finally {
    box.cleanup();
  }
});

test('the user-global entry names installed activation fallbacks', () => {
  const text = readFileSync(ENTRY_PATH, 'utf8');
  assert.ok(
    Buffer.byteLength(text, 'utf8') <= ENTRY_LIMIT_BYTES,
    `entry text must stay within ${ENTRY_LIMIT_BYTES} bytes`,
  );
  assert.match(text, /idd-activation/);
  assert.match(text, /--session-id/);
  assert.match(text, /binding-required/);
  assert.match(text, /selection\.status: ready/);
  assert.match(text, /selection\.recovery/);
  assert.match(
    text,
    /idd-onboard --distribution prepare --session-id <id> --source <checkout>/,
  );
  assert.match(text, /idd-onboard --distribution inspect --session-id <id>/);
  assert.match(text, /After prepare, rerun activation/);
  assert.match(text, /After repair, rerun activation/);
  assert.match(
    text,
    /Stop unless ready, binding-required, or recovery is prepare/,
  );
  assert.match(text, /~\/\.local\/bin\/idd-activation/);
  assert.ok(text.includes('& "$HOME\\.local\\bin\\idd-activation.cmd"'));
  assert.ok(text.includes('"%USERPROFILE%\\.local\\bin\\idd-activation.cmd"'));
  assert.doesNotMatch(text, /\$PAYLOAD\/scripts\/idd-activation\.mjs/);
});

test('the user-global entry opens with the Command Prompt launcher, not the bare command (#5227)', () => {
  const lines = readFileSync(ENTRY_PATH, 'utf8').split('\n');
  const commandPrompt = lines.indexOf(
    'Command Prompt, with stable ID; read JSON.',
  );
  assert.notEqual(commandPrompt, -1, 'the Command Prompt launcher line exists');
  const firstLauncher = lines.findIndex((line) =>
    line.includes('idd-activation'),
  );
  assert.equal(
    firstLauncher,
    commandPrompt + 1,
    'the first line that names the launcher is the Command Prompt form',
  );
  assert.ok(
    lines[commandPrompt + 1].includes(
      '"%USERPROFILE%\\.local\\bin\\idd-activation.cmd"',
    ),
  );
  assert.ok(lines[commandPrompt + 1].includes('--session-id'));
  const bare = lines
    .map((line, index) => ({ line, index }))
    .filter(({ line }) => /(?:^|[\s`])idd-activation --session-id/u.test(line));
  assert.equal(bare.length, 1, 'the bare command appears exactly once');
  assert.ok(
    bare[0].line.startsWith('POSIX/PowerShell:'),
    'the bare command sits on the POSIX/PowerShell line',
  );
});

test('the user-global entry uses the shortened scope and routing wording (#5227)', () => {
  const text = readFileSync(ENTRY_PATH, 'utf8');
  assert.ok(text.includes('Git repos; IDD issues/PRs only.'));
  assert.equal(text.includes('In Git repos'), false);
  assert.equal(text.includes('follow phase routing.'), false);
  assert.match(text, /instructionsRoot`;\s*follow routing\./u);
  // The off-PATH sentence wraps across two lines to stay under the 80-column
  // rule, so compare it with whitespace collapsed.
  const flat = text.replace(/\s+/gu, ' ');
  assert.ok(
    flat.includes(
      'Off PATH: POSIX `~/.local/bin/idd-activation --session-id <id>`; PowerShell `& "$HOME\\.local\\bin\\idd-activation.cmd" --session-id <id>`.',
    ),
  );
  const offPathStart = flat.indexOf('Off PATH:');
  const offPath = flat.slice(
    offPathStart,
    flat.indexOf('`.', flat.indexOf('PowerShell', offPathStart)) + 2,
  );
  assert.ok(offPath.includes('PowerShell'), offPath);
  assert.equal(offPath.includes('USERPROFILE'), false, offPath);
});

test('Windows cmd resolves the user-profile activation fallback', {
  skip: process.platform !== 'win32',
}, () => {
  const root = mkdtempSync(join(realpathSync(tmpdir()), 'idd-activation-cmd-'));
  try {
    const home = join(root, 'home with spaces');
    const localBin = join(home, '.local', 'bin');
    const command = join(localBin, 'idd-activation.cmd');
    mkdirSync(localBin, { recursive: true });
    writeFileSync(
      command,
      '@echo off\r\n"%IDD_NODE_EXECUTABLE%" "%IDD_ACTIVATION_SCRIPT%" %*\r\nexit /b %ERRORLEVEL%\r\n',
    );

    const commandLine =
      '""%USERPROFILE%\\.local\\bin\\idd-activation.cmd" --help"';
    const result = spawnSync(
      process.env.ComSpec ?? 'cmd.exe',
      ['/d', '/s', '/c', commandLine],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          USERPROFILE: home,
          IDD_NODE_EXECUTABLE: process.execPath,
          IDD_ACTIVATION_SCRIPT: resolve(
            REPO_ROOT,
            'scripts/idd-activation.mjs',
          ),
        },
        timeout: 10_000,
        windowsVerbatimArguments: true,
      },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Usage:/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('Windows PowerShell resolves the user-profile activation fallback', {
  skip: process.platform !== 'win32',
}, () => {
  const root = mkdtempSync(
    join(realpathSync(tmpdir()), 'idd-activation-powershell-'),
  );
  try {
    const home = join(root, 'home with spaces');
    const localBin = join(home, '.local', 'bin');
    const command = join(localBin, 'idd-activation.cmd');
    mkdirSync(localBin, { recursive: true });
    writeFileSync(
      command,
      '@echo off\r\necho idd-powershell-activation-fallback-ok\r\nexit /b 0\r\n',
    );

    const result = spawnSync(
      'powershell.exe',
      [
        '-NoLogo',
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        'Set-Variable -Name HOME -Value $env:IDD_TEST_HOME -Force; & "$HOME\\.local\\bin\\idd-activation.cmd"',
      ],
      {
        encoding: 'utf8',
        env: {
          ...process.env,
          IDD_TEST_HOME: home,
        },
        timeout: 10_000,
      },
    );

    assert.equal(result.error, undefined);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /idd-powershell-activation-fallback-ok/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('the activation CLI prints the JSON verdict for a directory', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(
      join(repo, '.github/instructions/idd-overview-core.instructions.md'),
      '# core\n',
    );
    const script = resolve(REPO_ROOT, 'scripts/idd-activation.mjs');
    assert.ok(existsSync(script), 'the built helper must exist');
    const result = spawnSync(
      process.execPath,
      [script, '--cwd', repo, '--session-id', 'session-cli'],
      {
        env: box.env,
        encoding: 'utf8',
      },
    );
    assert.equal(result.status, 0, result.stderr);
    const verdict = JSON.parse(result.stdout) as {
      active: boolean;
      tier: string;
      instructionsRoot: string | null;
      selection: {
        status: string;
        report?: { session: { id: string } };
      };
    };
    assert.equal(verdict.active, true);
    assert.equal(verdict.tier, 'repository-local');
    assert.equal(verdict.instructionsRoot, null);
    assert.equal(verdict.selection.status, 'not-ready');
    assert.equal(verdict.selection.report?.session.id, 'session-cli');
  } finally {
    box.cleanup();
  }
});

test('a legacy idd-policy.json also makes a minimal import', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, 'idd-policy.json'), '{}\n');
    installPayload(box.env);
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.tier, 'repository-local');
    assert.equal(result.reason, 'repository-policy-minimal-import');
  } finally {
    box.cleanup();
  }
});

test('a policy-only repository reports a payload that is not installed', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.active, false);
    assert.equal(result.reason, 'payload-not-installed');
  } finally {
    box.cleanup();
  }
});

test('inherited GIT_* variables do not redirect the repository lookup', () => {
  const box = sandbox();
  const saved = process.env.GIT_DIR;
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(
      join(repo, '.github/instructions/idd-overview-core.instructions.md'),
      '# core\n',
    );
    process.env.GIT_DIR = join(box.root, 'not-a-git-dir');
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.tier, 'repository-local');
    assert.equal(result.instructionsRoot, repo);
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR;
    else process.env.GIT_DIR = saved;
    box.cleanup();
  }
});

test('a directory at the instruction path does not count as instruction files', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    mkdirSync(
      join(repo, '.github/instructions/idd-overview-core.instructions.md'),
      { recursive: true },
    );
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.active, false);
    assert.equal(result.reason, 'no-activation-rule');
  } finally {
    box.cleanup();
  }
});

test('a directory at the installed instruction path reports a payload that is not installed', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    writeFile(join(repo, '.github/idd/config.json'), '{}\n');
    mkdirSync(
      join(
        box.env.XDG_DATA_HOME as string,
        'idd-skill',
        'current',
        '.github/instructions/idd-overview-core.instructions.md',
      ),
      { recursive: true },
    );
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.active, false);
    assert.equal(result.reason, 'payload-not-installed');
  } finally {
    box.cleanup();
  }
});

test('a directory at a policy path does not select minimal-import mode', () => {
  const box = sandbox();
  try {
    const repo = makeRepo(join(box.root, 'repo'));
    mkdirSync(join(repo, '.github/idd/config.json'), { recursive: true });
    installPayload(box.env);
    const result = computeActivation({ cwd: repo, env: box.env });
    assert.equal(result.active, false);
    assert.equal(result.reason, 'no-activation-rule');
  } finally {
    box.cleanup();
  }
});

// #5467: the repository instructions opt-in (roadmap #5464). A default branch
// that opts in and matches the checkout reports `ready`; every other case keeps
// today's output, which is pinned by the SHA-256 of its normalized JSON.
const OPT_IN_CONFIG = '{"instructionsSource":"repository-local"}\n';
const OPT_IN_SESSION = 'session-abc123';
const OPT_IN_CORE = '.github/instructions/idd-overview-core.instructions.md';
const OPT_IN_SKILL = '.claude/skills/demo/SKILL.md';
const OPT_IN_ALLOWED = new Set([
  'rev-parse',
  'remote',
  'config',
  'symbolic-ref',
  'show',
  'ls-tree',
  'hash-object',
  'merge-base',
  'rev-list',
]);

// SHA-256 of today's normalized output for each case, captured from the
// unmodified source before the change (#5467). The scenarios below rebuild the
// same fixtures, so a changed decision shows up as a changed hash.
const BASELINE_SHA256: Record<string, string> = {
  mm_conflict:
    '547d0c6d4b45b41a9efe374466b9602083d10dc5b280c170480b469fa9c70779',
  mm_diagnostic:
    'f2a8d49bc950dd6f3de6a54b417f702f8cdc5a293266b1667791ca37bc5771ab',
  mm_legacy: 'f228d449de3bcd294a50aa2b3a95d4af7d3fdec9b71d1678af58368e60d5b548',
  f_working_only_setting:
    '10def32abdf9eddd6ba130aa46234adaabcc6daff209c6baffcd59923783a3df',
  g_no_origin_head:
    '10def32abdf9eddd6ba130aa46234adaabcc6daff209c6baffcd59923783a3df',
  h_dangling_head:
    '10def32abdf9eddd6ba130aa46234adaabcc6daff209c6baffcd59923783a3df',
  i_invalid_json:
    'f2a8d49bc950dd6f3de6a54b417f702f8cdc5a293266b1667791ca37bc5771ab',
  i_null: 'f2a8d49bc950dd6f3de6a54b417f702f8cdc5a293266b1667791ca37bc5771ab',
  i_array: 'f2a8d49bc950dd6f3de6a54b417f702f8cdc5a293266b1667791ca37bc5771ab',
  i_other_value:
    '10def32abdf9eddd6ba130aa46234adaabcc6daff209c6baffcd59923783a3df',
  j_working_symlink:
    '10def32abdf9eddd6ba130aa46234adaabcc6daff209c6baffcd59923783a3df',
  k_committed_symlink:
    '10def32abdf9eddd6ba130aa46234adaabcc6daff209c6baffcd59923783a3df',
  m_conflict:
    '547d0c6d4b45b41a9efe374466b9602083d10dc5b280c170480b469fa9c70779',
  m2_policy_diagnostic:
    'f2a8d49bc950dd6f3de6a54b417f702f8cdc5a293266b1667791ca37bc5771ab',
  n_legacy_receipt:
    'f228d449de3bcd294a50aa2b3a95d4af7d3fdec9b71d1678af58368e60d5b548',
  o_unresolved_root:
    '00a11a116a9918202c00f90bf7e14c87c6231b06457a61ca0583dd9d22b8eebe',
  p_empty_session:
    'f9fc1036b1d7eaa9c8cda8e678a9fd7a258fc777c1625ccc64fd940b1d3ccceb',
  control_plain:
    '10def32abdf9eddd6ba130aa46234adaabcc6daff209c6baffcd59923783a3df',
  l_blobless:
    '10def32abdf9eddd6ba130aa46234adaabcc6daff209c6baffcd59923783a3df',
};

interface OptInSetup {
  defaultConfig?: string | null;
  defaultTreeExtra?: boolean;
  dirtyConfig?: string;
  workingExtra?: boolean;
  workingEdit?: boolean;
  workingMissing?: boolean;
  noOriginHead?: boolean;
  danglingHead?: boolean;
  workingSymlink?: boolean;
  committedSymlink?: boolean;
  skills?: boolean;
  receipt?: 'none' | 'verified' | 'conflict' | 'legacy';
  env?: 'normal' | 'unqualified';
  sessionId?: string;
}

function optInGit(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c',
      'user.name=t',
      '-c',
      'user.email=t@example.com',
      '-c',
      'commit.gpgsign=false',
      ...args,
    ],
    { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] },
  );
}

/** The real runner, with the same GIT_* stripping as the production default. */
function optInRealGit(args: string[], cwd: string): string {
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')),
  );
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * Records each call and fails the test on a subcommand outside the allowance.
 * Every opt-in read must carry `--no-lazy-fetch` as its first argument, so the
 * recorded argument lists, not only the subcommands, are checked.
 */
function optInSpy(calls: string[][]) {
  return (args: string[], cwd: string): string => {
    const sub = args[0] === '--no-lazy-fetch' ? args[1] : args[0];
    calls.push(args);
    assert.ok(
      OPT_IN_ALLOWED.has(sub as string),
      `unexpected git subcommand: ${args.join(' ')}`,
    );
    const optInRead =
      [
        'symbolic-ref',
        'show',
        'ls-tree',
        'hash-object',
        'merge-base',
        'rev-list',
      ].includes(sub as string) || args.includes('--verify');
    if (optInRead) {
      assert.equal(
        args[0],
        '--no-lazy-fetch',
        `opt-in read without --no-lazy-fetch: ${args.join(' ')}`,
      );
    }
    return optInRealGit(args, cwd);
  };
}

function writeText(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

/**
 * Build one fixture and return the normalized result of
 * `computeActivationForSession`. The temporary root is replaced with <ROOT>, so
 * the output can be compared across runs.
 */
function optInScenario(
  setup: OptInSetup,
  runGit?: (args: string[], cwd: string) => string,
  inspectRouting?: Parameters<
    typeof computeActivationForSession
  >[0]['inspectRouting'],
): unknown {
  const root = mkdtempSync(join(tmpdir(), 'b5467-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const xdg = join(root, 'data');
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  optInGit(repo, ['init', '--quiet']);
  optInGit(repo, ['commit', '--allow-empty', '--quiet', '-m', 'init']);
  writeText(join(repo, OPT_IN_CORE), '# core\n');
  if (setup.defaultConfig !== null) {
    writeText(
      join(repo, '.github/idd/config.json'),
      setup.defaultConfig ?? OPT_IN_CONFIG,
    );
  }
  if (setup.defaultTreeExtra) {
    writeText(join(repo, '.github/instructions/extra.instructions.md'), 'x\n');
  }
  if (setup.committedSymlink) {
    symlinkSync(
      'idd-overview-core.instructions.md',
      join(repo, '.github/instructions/link.instructions.md'),
    );
  }
  if (setup.skills) writeText(join(repo, OPT_IN_SKILL), 'skill v1\n');
  optInGit(repo, ['add', '-A']);
  optInGit(repo, ['commit', '--quiet', '-m', 'content']);
  optInGit(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
  if (setup.danglingHead) {
    optInGit(repo, [
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/missing',
    ]);
  } else if (!setup.noOriginHead) {
    optInGit(repo, [
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
    ]);
  }
  if (setup.workingEdit) writeText(join(repo, OPT_IN_CORE), '# edited\n');
  if (setup.workingExtra) {
    writeText(
      join(repo, '.github/instructions/untracked.instructions.md'),
      'u\n',
    );
  }
  if (setup.workingMissing) {
    unlinkSync(join(repo, '.github/instructions/extra.instructions.md'));
  }
  if (setup.workingSymlink) {
    symlinkSync(
      'idd-overview-core.instructions.md',
      join(repo, '.github/instructions/working-link.instructions.md'),
    );
  }
  if (setup.dirtyConfig !== undefined) {
    writeText(join(repo, '.github/idd/config.json'), setup.dirtyConfig);
  }
  writeText(join(xdg, 'idd-skill', 'current', OPT_IN_CORE), '# core\n');
  const dataRoot = join(xdg, 'idd-skill');
  if (setup.receipt === 'verified') writeReceipt(dataRoot, []);
  if (setup.receipt === 'conflict') {
    writeText(join(dataRoot, 'receipt.json'), '{corrupt');
  }
  if (setup.receipt === 'legacy') {
    writeText(join(dataRoot, 'receipt.json'), '{"version":0,"entries":[]}\n');
  }
  const env: NodeJS.ProcessEnv =
    setup.env === 'unqualified'
      ? {
          HOME: 'relative-home',
          XDG_DATA_HOME: 'relative-data',
          XDG_CONFIG_HOME: join(root, 'config'),
        }
      : {
          HOME: home,
          XDG_CONFIG_HOME: join(root, 'config'),
          XDG_DATA_HOME: xdg,
        };
  try {
    const result = computeActivationForSession({
      cwd: realpathSync(repo),
      env,
      homedir: env.HOME,
      sessionId: setup.sessionId ?? OPT_IN_SESSION,
      ...(runGit === undefined ? {} : { runGit }),
      ...(inspectRouting === undefined ? {} : { inspectRouting }),
    });
    return normalizeOptIn(result, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function normalizeOptIn(value: unknown, root: string): unknown {
  const text = JSON.stringify(value);
  return JSON.parse(
    text.split(realpathSync(root)).join('<ROOT>').split(root).join('<ROOT>'),
  );
}

function optInHash(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** A clone whose default-branch trees are not local (#5467 l). */
function optInBlobless(): unknown {
  const root = mkdtempSync(join(tmpdir(), 'b5467l-'));
  try {
    const src = join(root, 'src');
    mkdirSync(src, { recursive: true });
    optInGit(src, ['init', '--quiet']);
    optInGit(src, ['config', 'uploadpack.allowFilter', 'true']);
    optInGit(src, ['commit', '--allow-empty', '--quiet', '-m', 'init']);
    writeText(join(src, OPT_IN_CORE), '# core\n');
    writeText(join(src, '.github/idd/config.json'), OPT_IN_CONFIG);
    optInGit(src, ['add', '-A']);
    optInGit(src, ['commit', '--quiet', '-m', 'content']);
    const repo = join(root, 'repo');
    optInGit(root, [
      'clone',
      '--quiet',
      '--filter=tree:0',
      '--no-checkout',
      `file://${src}`,
      repo,
    ]);
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    const xdg = join(root, 'data');
    writeText(join(xdg, 'idd-skill', 'current', OPT_IN_CORE), '# core\n');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const result = computeActivationForSession({
      cwd: realpathSync(repo),
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_DATA_HOME: xdg,
      },
      homedir: home,
      sessionId: OPT_IN_SESSION,
    });
    return normalizeOptIn(result, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const OPT_IN_BASELINE_CASES: Record<string, OptInSetup> = {
  mm_conflict: { workingEdit: true, receipt: 'conflict' },
  mm_diagnostic: { workingEdit: true, dirtyConfig: '{broken' },
  mm_legacy: { workingEdit: true, receipt: 'legacy' },
  f_working_only_setting: {
    defaultConfig: null,
    dirtyConfig: OPT_IN_CONFIG,
  },
  g_no_origin_head: { noOriginHead: true },
  h_dangling_head: { danglingHead: true },
  i_invalid_json: { defaultConfig: '{not json' },
  i_null: { defaultConfig: 'null' },
  i_array: { defaultConfig: '[]' },
  i_other_value: { defaultConfig: '{"instructionsSource":"distribution"}' },
  j_working_symlink: { workingSymlink: true },
  k_committed_symlink: { committedSymlink: true },
  m_conflict: { receipt: 'conflict' },
  m2_policy_diagnostic: { dirtyConfig: '{broken' },
  n_legacy_receipt: { receipt: 'legacy' },
  o_unresolved_root: { env: 'unqualified' },
  p_empty_session: { sessionId: '' },
  control_plain: { defaultConfig: null },
};

for (const [name, setup] of Object.entries(OPT_IN_BASELINE_CASES)) {
  test(`#5467 ${name}: keeps today's output, pinned to the unmodified source`, () => {
    assert.equal(optInHash(optInScenario(setup)), BASELINE_SHA256[name]);
  });
}

/** Writes the commit's changes and returns its full SHA (#5496). */
function commitAllAt(repo: string, message: string): string {
  optInGit(repo, ['add', '-A']);
  optInGit(repo, ['commit', '--quiet', '-m', message]);
  return optInGit(repo, ['rev-parse', 'HEAD']).trim();
}

/** Points the default-branch ref and its origin HEAD at `commit` (#5496). */
function publishDefault(repo: string, commit: string): void {
  optInGit(repo, ['update-ref', 'refs/remotes/origin/main', commit]);
  optInGit(repo, [
    'symbolic-ref',
    'refs/remotes/origin/HEAD',
    'refs/remotes/origin/main',
  ]);
}

/**
 * A history fixture for the branch-point rules (#5496). `build` makes the
 * commits and leaves HEAD where the case needs it; the core file is written to
 * the data root, as `optInScenario` does.
 */
function optInHistoryScenario(
  build: (repo: string) => void,
  runGit?: (args: string[], cwd: string) => string,
  inspectRouting?: Parameters<
    typeof computeActivationForSession
  >[0]['inspectRouting'],
): unknown {
  const root = mkdtempSync(join(tmpdir(), 'b5496-'));
  const home = join(root, 'home');
  mkdirSync(home, { recursive: true });
  const xdg = join(root, 'data');
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  optInGit(repo, ['init', '--quiet']);
  build(repo);
  writeText(join(xdg, 'idd-skill', 'current', OPT_IN_CORE), '# core\n');
  const env: NodeJS.ProcessEnv = {
    HOME: home,
    XDG_CONFIG_HOME: join(root, 'config'),
    XDG_DATA_HOME: xdg,
  };
  try {
    const result = computeActivationForSession({
      cwd: realpathSync(repo),
      env,
      homedir: env.HOME,
      sessionId: OPT_IN_SESSION,
      ...(runGit === undefined ? {} : { runGit }),
      ...(inspectRouting === undefined ? {} : { inspectRouting }),
    });
    return normalizeOptIn(result, root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

/** The output of a checkout whose instruction files match neither accepted tree. */
const OPT_IN_MISMATCH = {
  active: true,
  tier: 'repository-local',
  instructionsRoot: null,
  reason: 'repository-instruction-files',
  selection: {
    status: 'not-ready',
    recovery: 'use-matching-checkout',
    reason: 'repository-instructions-mismatch',
  },
};

// #5496: changed instruction files are a mismatch, not today's migrate output.
for (const [name, setup] of Object.entries({
  c_working_edit: { workingEdit: true },
  d_untracked_extra: { workingExtra: true },
  e_missing_from_checkout: { defaultTreeExtra: true, workingMissing: true },
})) {
  test(`#5496 ${name}: a changed instruction file reports the mismatch`, () => {
    assert.deepEqual(optInScenario(setup), OPT_IN_MISMATCH);
  });
}

test('#5496 8a: a default branch one instruction commit ahead gives ready on the parent', () => {
  const calls: string[][] = [];
  const result = optInHistoryScenario((repo) => {
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    const c1 = commitAllAt(repo, 'c1');
    writeText(join(repo, '.github/instructions/extra.instructions.md'), 'x\n');
    const c2 = commitAllAt(repo, 'c2');
    publishDefault(repo, c2);
    optInGit(repo, ['reset', '--quiet', '--hard', c1]);
  }, optInSpy(calls)) as Record<string, unknown>;
  assert.equal(result.instructionsRoot, '<ROOT>/repo');
  assert.deepEqual(result.selection, {
    status: 'ready',
    recovery: 'none',
    reason: 'repository-instructions-opt-in',
  });
  assert.ok(calls.length > 0);
});

test('#5496 8b: a branch from an older default tip, with one commit that touches no instruction file, gives ready', () => {
  const calls: string[][] = [];
  const result = optInHistoryScenario((repo) => {
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    const c1 = commitAllAt(repo, 'c1');
    optInGit(repo, ['checkout', '-q', '-b', 'issue']);
    writeText(join(repo, 'notes.txt'), 'n\n');
    commitAllAt(repo, 'issue work');
    optInGit(repo, ['checkout', '-q', '-b', 'mainline', c1]);
    writeText(join(repo, '.github/instructions/extra.instructions.md'), 'x\n');
    const c2 = commitAllAt(repo, 'c2');
    publishDefault(repo, c2);
    optInGit(repo, ['checkout', '-q', 'issue']);
  }, optInSpy(calls)) as Record<string, unknown>;
  assert.deepEqual(result.selection, {
    status: 'ready',
    recovery: 'none',
    reason: 'repository-instructions-opt-in',
  });
  assert.ok(calls.length > 0);
});

test('#5496 8c: a checkout at a second-parent commit of a default-branch merge is a mismatch', () => {
  const calls: string[][] = [];
  const result = optInHistoryScenario((repo) => {
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    const c0 = commitAllAt(repo, 'c0');
    optInGit(repo, ['checkout', '-q', '-b', 'side']);
    writeText(join(repo, '.github/instructions/side.instructions.md'), 's\n');
    const side = commitAllAt(repo, 'side');
    optInGit(repo, ['checkout', '-q', '-b', 'mainline', c0]);
    writeText(
      join(repo, '.github/instructions/mainonly.instructions.md'),
      'm\n',
    );
    commitAllAt(repo, 'main work');
    optInGit(repo, ['merge', '--no-ff', '-q', 'side', '-m', 'merge side']);
    publishDefault(repo, optInGit(repo, ['rev-parse', 'HEAD']).trim());
    optInGit(repo, ['checkout', '-q', side]);
  }, optInSpy(calls));
  assert.deepEqual(result, OPT_IN_MISMATCH);
  assert.ok(calls.length > 0);
});

test('#5496 8d: an orphan checkout with no common ancestor is a mismatch', () => {
  const calls: string[][] = [];
  const result = optInHistoryScenario((repo) => {
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    publishDefault(repo, commitAllAt(repo, 'c0'));
    optInGit(repo, ['checkout', '-q', '--orphan', 'other']);
    rmSync(join(repo, '.github'), { recursive: true, force: true });
    writeText(join(repo, OPT_IN_CORE), '# other\n');
    commitAllAt(repo, 'orphan');
  }, optInSpy(calls));
  assert.deepEqual(result, OPT_IN_MISMATCH);
  assert.ok(calls.length > 0);
});

test('#5496 8e: a checkout at a commit from before the default branch opted in is a mismatch', () => {
  const calls: string[][] = [];
  const result = optInHistoryScenario((repo) => {
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    const c0 = commitAllAt(repo, 'c0');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    commitAllAt(repo, 'c1');
    writeText(join(repo, '.github/instructions/more.instructions.md'), 'm\n');
    publishDefault(repo, commitAllAt(repo, 'c2'));
    optInGit(repo, ['checkout', '-q', '--detach', c0]);
  }, optInSpy(calls));
  assert.deepEqual(result, OPT_IN_MISMATCH);
  assert.ok(calls.length > 0);
});

test('#5496 8h: two merge bases give no candidate, so a checkout equal to one of them is a mismatch', () => {
  const calls: string[][] = [];
  let bases: string[] = [];
  const result = optInHistoryScenario((repo) => {
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    const c0 = commitAllAt(repo, 'c0');
    optInGit(repo, ['checkout', '-q', '-b', 'bee', c0]);
    writeText(join(repo, '.github/instructions/b.instructions.md'), 'b\n');
    const b = commitAllAt(repo, 'b');
    optInGit(repo, ['checkout', '-q', '-b', 'ay', c0]);
    writeText(join(repo, '.github/instructions/b.instructions.md'), 'b\n');
    const a = commitAllAt(repo, 'a');
    optInGit(repo, ['checkout', '-q', '-b', 'xx', a]);
    optInGit(repo, ['merge', '--no-ff', '-q', b, '-m', 'x']);
    const x = optInGit(repo, ['rev-parse', 'HEAD']).trim();
    optInGit(repo, ['checkout', '-q', '-b', 'yy', b]);
    optInGit(repo, ['merge', '--no-ff', '-q', a, '-m', 'y']);
    writeText(join(repo, '.github/instructions/d.instructions.md'), 'd\n');
    const d = commitAllAt(repo, 'd');
    bases = optInGit(repo, ['merge-base', '--all', x, d])
      .split('\n')
      .filter((line) => line !== '');
    // The premise: the checkout's tree equals one base's tree.
    assert.equal(
      optInGit(repo, ['rev-parse', `${b}^{tree}`]).trim(),
      optInGit(repo, ['rev-parse', `${x}^{tree}`]).trim(),
    );
    publishDefault(repo, d);
    optInGit(repo, ['checkout', '-q', '--detach', x]);
  }, optInSpy(calls));
  assert.equal(bases.length, 2);
  assert.deepEqual(result, OPT_IN_MISMATCH);
  assert.ok(calls.length > 0);
});

/** Today's routing with no opt-in (#5496 fail-closed): migrate, not a mismatch. */
function assertTodaysRouting(result: unknown): void {
  const selection = (result as Record<string, unknown>).selection as Record<
    string,
    unknown
  >;
  assert.equal(selection.status, 'not-ready');
  assert.equal(selection.reason, 'migration-required');
  assert.equal(selection.recovery, 'migrate');
}

/** Builds the branch-point fixture: the checkout is the branch point, and the default branch moved on. */
function branchPointFixture(repo: string, pointRef: { value: string }): void {
  writeText(join(repo, OPT_IN_CORE), '# core\n');
  writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
  pointRef.value = commitAllAt(repo, 'c1');
  writeText(join(repo, '.github/instructions/extra.instructions.md'), 'x\n');
  publishDefault(repo, commitAllAt(repo, 'c2'));
  optInGit(repo, ['reset', '--quiet', '--hard', pointRef.value]);
  writeText(join(repo, OPT_IN_CORE), '# edited\n');
}

test('#5496 8i: a failed read of the branch-point tree keeps the current routing', () => {
  const point = { value: '' };
  let intercepted = 0;
  // Only the recursive instruction-tree listing is failed. The config existence
  // check of the branch point is an earlier ls-tree and must pass.
  const failing = (args: string[], cwd: string): string => {
    if (
      args[1] === 'ls-tree' &&
      args.includes('-r') &&
      args.includes('.github/instructions') &&
      point.value !== '' &&
      args.includes(point.value)
    ) {
      intercepted += 1;
      throw new Error('simulated read failure');
    }
    return optInRealGit(args, cwd);
  };
  assertTodaysRouting(
    optInHistoryScenario((repo) => branchPointFixture(repo, point), failing),
  );
  assert.equal(
    intercepted,
    1,
    'the instruction-tree read of the branch point was reached',
  );
});

test('#5496 8j: a failed read of the branch-point config keeps the current routing', () => {
  const point = { value: '' };
  const failing = (args: string[], cwd: string): string => {
    if (
      args[1] === 'show' &&
      point.value !== '' &&
      args.includes(`${point.value}:.github/idd/config.json`)
    ) {
      throw new Error('simulated read failure');
    }
    return optInRealGit(args, cwd);
  };
  assertTodaysRouting(
    optInHistoryScenario((repo) => branchPointFixture(repo, point), failing),
  );
});

test('#5496 8k: a failed merge-base read keeps the current routing', () => {
  const failing = (args: string[], cwd: string): string => {
    if (args[1] === 'merge-base') {
      throw Object.assign(new Error('fatal: bad object'), { status: 128 });
    }
    return optInRealGit(args, cwd);
  };
  const point = { value: '' };
  assertTodaysRouting(
    optInHistoryScenario((repo) => branchPointFixture(repo, point), failing),
  );
});

// #5496: the routing result passes through unchanged, except migration-required.
const INJECTED_ROUTING: Array<[string, unknown, Record<string, unknown>]> = [
  [
    'ready',
    {
      route: 'prepared-set',
      instructionsRoot: '/injected/root',
      report: {
        session: { id: OPT_IN_SESSION, binding: 'bound' },
        verdict: 'session-bound',
        recovery: 'none',
      },
    },
    { instructionsRoot: '/injected/root', status: 'ready', recovery: 'none' },
  ],
  [
    'binding-required',
    {
      route: 'prepared-set',
      instructionsRoot: '/injected/root',
      bindBlocker: null,
      report: {
        session: { id: OPT_IN_SESSION, binding: 'unbound' },
        verdict: 'coherent-candidate',
        recovery: 'bind',
      },
    },
    { instructionsRoot: null, status: 'binding-required', recovery: 'bind' },
  ],
  [
    'not-ready prepare',
    {
      route: 'none',
      instructionsRoot: null,
      report: {
        session: { id: OPT_IN_SESSION, binding: 'unbound' },
        verdict: 'preparation-missing',
        recovery: 'prepare',
      },
    },
    {
      instructionsRoot: null,
      status: 'not-ready',
      recovery: 'prepare',
      reason: 'preparation-missing',
    },
  ],
];

for (const [name, routing, expected] of INJECTED_ROUTING) {
  test(`#5496 8g: a mismatch returns the injected ${name} routing unchanged`, () => {
    const result = optInScenario(
      { workingEdit: true },
      undefined,
      (() => routing) as never,
    ) as Record<string, unknown>;
    assert.equal(result.instructionsRoot, expected.instructionsRoot);
    const selection = result.selection as Record<string, unknown>;
    assert.equal(selection.status, expected.status);
    assert.equal(selection.recovery, expected.recovery);
    assert.equal(selection.reason, expected.reason);
  });
}

test("#5467 l_blobless: an unreadable default tree keeps today's output", () => {
  assert.equal(optInHash(optInBlobless()), BASELINE_SHA256.l_blobless);
});

test('#5467 6a: an opted-in checkout with a verified receipt reports ready at the checkout root', () => {
  const calls: string[][] = [];
  const result = optInScenario(
    { receipt: 'verified' },
    optInSpy(calls),
  ) as Record<string, unknown>;
  assert.deepEqual(result, {
    active: true,
    tier: 'repository-local',
    instructionsRoot: '<ROOT>/repo',
    reason: 'repository-instruction-files',
    selection: {
      status: 'ready',
      recovery: 'none',
      reason: 'repository-instructions-opt-in',
    },
  });
  assert.ok(calls.length > 0);
});

test('#5467 non-ASCII instruction filenames still match the checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'b5467u-'));
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    optInGit(repo, ['init', '--quiet']);
    optInGit(repo, ['commit', '--allow-empty', '--quiet', '-m', 'init']);
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/instructions/é.instructions.md'), 'e\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    optInGit(repo, ['add', '-A']);
    optInGit(repo, ['commit', '--quiet', '-m', 'content']);
    optInGit(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    optInGit(repo, [
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
    ]);
    const xdg = join(root, 'data');
    writeText(join(xdg, 'idd-skill', 'current', OPT_IN_CORE), '# core\n');
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const result = computeActivationForSession({
      cwd: realpathSync(repo),
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_DATA_HOME: xdg,
      },
      homedir: home,
      sessionId: OPT_IN_SESSION,
    });
    assert.equal(result.selection?.status, 'ready');
    assert.equal(result.selection?.reason, 'repository-instructions-opt-in');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('#5467 6b: an opted-in checkout with an absent receipt reports ready', () => {
  const result = optInScenario({ receipt: 'none' }) as Record<string, unknown>;
  assert.equal((result.selection as { status: string }).status, 'ready');
  assert.equal(result.instructionsRoot, '<ROOT>/repo');
});

test('#5467 6q: a linked worktree with the opt-in satisfied reports ready at its own root', () => {
  const root = mkdtempSync(join(tmpdir(), 'b5467q-'));
  try {
    const repo = join(root, 'repo');
    mkdirSync(repo, { recursive: true });
    optInGit(repo, ['init', '--quiet']);
    optInGit(repo, ['commit', '--allow-empty', '--quiet', '-m', 'init']);
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    optInGit(repo, ['add', '-A']);
    optInGit(repo, ['commit', '--quiet', '-m', 'content']);
    optInGit(repo, ['update-ref', 'refs/remotes/origin/main', 'HEAD']);
    optInGit(repo, [
      'symbolic-ref',
      'refs/remotes/origin/HEAD',
      'refs/remotes/origin/main',
    ]);
    const linked = join(root, 'linked');
    optInGit(repo, ['worktree', 'add', '--quiet', '-b', 'feature', linked]);
    const xdg = join(root, 'data');
    writeText(join(xdg, 'idd-skill', 'current', OPT_IN_CORE), '# core\n');
    writeReceipt(join(xdg, 'idd-skill'), []);
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    const result = computeActivationForSession({
      cwd: realpathSync(linked),
      env: {
        HOME: home,
        XDG_CONFIG_HOME: join(root, 'config'),
        XDG_DATA_HOME: xdg,
      },
      homedir: home,
      sessionId: OPT_IN_SESSION,
    });
    assert.equal(result.instructionsRoot, realpathSync(linked));
    assert.equal(result.selection?.status, 'ready');
    assert.equal(result.selection?.reason, 'repository-instructions-opt-in');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// #5497: the checkout's own skills, `selection.repositorySkillsRoot`, only when
// one accepted candidate has the same skill tree and the same instruction
// tree as the checkout.
const SKILL_ROOT = '<ROOT>/repo/.claude/skills';
const READY_OPT_IN = {
  status: 'ready',
  recovery: 'none',
  reason: 'repository-instructions-opt-in',
};

/** A first commit with the opt-in config, the core file, and one skill file. */
function baseWithSkills(repo: string, skill: string): string {
  writeText(join(repo, OPT_IN_CORE), '# core\n');
  writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
  writeText(join(repo, OPT_IN_SKILL), skill);
  return commitAllAt(repo, 'c1');
}

test('#5497 4a: a skill tree equal to the default branch reports the skill root', () => {
  const calls: string[][] = [];
  const result = optInScenario({ skills: true }, optInSpy(calls)) as Record<
    string,
    unknown
  >;
  assert.deepEqual(result.selection, {
    ...READY_OPT_IN,
    repositorySkillsRoot: SKILL_ROOT,
  });
  assert.ok(calls.length > 0);
});

test('#5497 4b: one edited file under the checkout skill tree removes the skill root', () => {
  const result = optInHistoryScenario((repo) => {
    publishDefault(repo, baseWithSkills(repo, 'skill v1\n'));
    writeText(join(repo, OPT_IN_SKILL), 'skill v2\n');
  }) as Record<string, unknown>;
  assert.deepEqual(result.selection, READY_OPT_IN);
});

test('#5497 4c: one untracked extra file under the checkout skill tree removes the skill root', () => {
  const result = optInHistoryScenario((repo) => {
    publishDefault(repo, baseWithSkills(repo, 'skill v1\n'));
    writeText(join(repo, '.claude/skills/demo/extra.md'), 'x\n');
  }) as Record<string, unknown>;
  assert.deepEqual(result.selection, READY_OPT_IN);
});

test('#5497 4d: a symbolic link under the checkout skill tree removes the skill root', () => {
  const result = optInHistoryScenario((repo) => {
    publishDefault(repo, baseWithSkills(repo, 'skill v1\n'));
    symlinkSync('SKILL.md', join(repo, '.claude/skills/demo/link.md'));
  }) as Record<string, unknown>;
  assert.deepEqual(result.selection, READY_OPT_IN);
});

test('#5497 4e: no skill tree in any candidate gives ready without the skill root', () => {
  const result = optInHistoryScenario((repo) => {
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    publishDefault(repo, commitAllAt(repo, 'c1'));
    writeText(join(repo, OPT_IN_SKILL), 'untracked\n');
  }) as Record<string, unknown>;
  assert.deepEqual(result.selection, READY_OPT_IN);
});

test('#5497 4f: one tracked skill file missing from the checkout removes the skill root', () => {
  const result = optInHistoryScenario((repo) => {
    publishDefault(repo, baseWithSkills(repo, 'skill v1\n'));
    unlinkSync(join(repo, OPT_IN_SKILL));
  }) as Record<string, unknown>;
  assert.deepEqual(result.selection, READY_OPT_IN);
});

test('#5497 4g: a committed symbolic link in the candidate skill tree is rejected by its mode', () => {
  const result = optInHistoryScenario((repo) => {
    writeText(join(repo, OPT_IN_CORE), '# core\n');
    writeText(join(repo, '.github/idd/config.json'), OPT_IN_CONFIG);
    mkdirSync(join(repo, '.claude/skills'), { recursive: true });
    symlinkSync('demo/SKILL.md', join(repo, '.claude/skills/link'));
    publishDefault(repo, commitAllAt(repo, 'c1'));
    // The core.symlinks=false shape: the same bytes as a regular file, so only
    // the mode check of the candidate tree can reject it.
    unlinkSync(join(repo, '.claude/skills/link'));
    writeText(join(repo, '.claude/skills/link'), 'demo/SKILL.md');
  }) as Record<string, unknown>;
  assert.deepEqual(result.selection, READY_OPT_IN);
});

test('#5497 4h: a skill tree in the candidate with the checkout directory deleted gives ready without an error', () => {
  const result = optInHistoryScenario((repo) => {
    publishDefault(repo, baseWithSkills(repo, 'skill v1\n'));
    rmSync(join(repo, '.claude'), { recursive: true, force: true });
  }) as Record<string, unknown>;
  assert.deepEqual(result.selection, READY_OPT_IN);
});

test('#5497 4i: the default branch changes an instruction file and a skill file, and the checkout equals the branch point, gives the skill root', () => {
  const calls: string[][] = [];
  const result = optInHistoryScenario((repo) => {
    const c1 = baseWithSkills(repo, 'skill v1\n');
    writeText(join(repo, '.github/instructions/extra.instructions.md'), 'x\n');
    writeText(join(repo, OPT_IN_SKILL), 'skill v2\n');
    publishDefault(repo, commitAllAt(repo, 'c2'));
    optInGit(repo, ['reset', '--quiet', '--hard', c1]);
  }, optInSpy(calls)) as Record<string, unknown>;
  assert.deepEqual(result.selection, {
    ...READY_OPT_IN,
    repositorySkillsRoot: SKILL_ROOT,
  });
  assert.ok(calls.length > 0);
});

test('#5497 4j: the default branch changes only a skill file, and the checkout equals the branch point in skills, gives the skill root', () => {
  const calls: string[][] = [];
  const result = optInHistoryScenario((repo) => {
    const c1 = baseWithSkills(repo, 'skill v1\n');
    writeText(join(repo, OPT_IN_SKILL), 'skill v2\n');
    publishDefault(repo, commitAllAt(repo, 'c2'));
    optInGit(repo, ['reset', '--quiet', '--hard', c1]);
  }, optInSpy(calls)) as Record<string, unknown>;
  assert.deepEqual(result.selection, {
    ...READY_OPT_IN,
    repositorySkillsRoot: SKILL_ROOT,
  });
  assert.ok(calls.length > 0);
});

test('#5497 4k: instruction files match only the branch point and skills match only the default branch gives no skill root', () => {
  const result = optInHistoryScenario((repo) => {
    const c1 = baseWithSkills(repo, 'skill v1\n');
    writeText(join(repo, '.github/instructions/extra.instructions.md'), 'x\n');
    writeText(join(repo, OPT_IN_SKILL), 'skill v2\n');
    publishDefault(repo, commitAllAt(repo, 'c2'));
    optInGit(repo, ['reset', '--quiet', '--hard', c1]);
    writeText(join(repo, OPT_IN_SKILL), 'skill v2\n');
  }) as Record<string, unknown>;
  assert.deepEqual(result.selection, READY_OPT_IN);
});

test('#5497 4l: a skill tree equal to the default branch keeps the output of a conflict receipt, without the skill root', () => {
  assert.deepEqual(
    optInScenario({ skills: true, receipt: 'conflict' }),
    optInScenario({ receipt: 'conflict' }),
  );
});

test('#5497 4l: a skill tree equal to the default branch keeps the output of a policy diagnostic, without the skill root', () => {
  assert.deepEqual(
    optInScenario({ skills: true, dirtyConfig: '{broken' }),
    optInScenario({ dirtyConfig: '{broken' }),
  );
});

test('#5497 4l: a skill tree equal to the default branch keeps the mismatch output of an edited instruction file', () => {
  assert.deepEqual(
    optInScenario({ skills: true, workingEdit: true }),
    OPT_IN_MISMATCH,
  );
});

// #5550: the cause belongs to `inspect`. Activation embeds the routing report
// without it, so a refused routing result keeps today's activation output.
test('#5550 activation omits the cause from the report it embeds', () => {
  for (const receipt of ['conflict', 'legacy'] as const) {
    const output = JSON.stringify(optInScenario({ receipt }));
    assert.match(output, /"report"/, `${receipt}: no embedded report`);
    assert.doesNotMatch(output, /"cause"/, `${receipt}: cause leaked`);
  }
});

// #5585: the repository-local instruction check compares the same trees as the
// gate, without the default branch's opt-in, and adds `skills/`.

const CHECK_CLI = resolve(
  REPO_ROOT,
  'scripts/repository-instructions-check.mjs',
);
const CHECK_MIRROR_SKILL = '.claude/skills/s/SKILL.md';
const CHECK_SHIPPED_SKILL = 'skills/s/SKILL.md';
const CHECK_PATHSPEC_VARIABLES = [
  'GIT_LITERAL_PATHSPECS',
  'GIT_GLOB_PATHSPECS',
  'GIT_NOGLOB_PATHSPECS',
  'GIT_ICASE_PATHSPECS',
] as const;

/** Writes the configuration and one file under each checked directory. */
function writeCheckBase(repo: string, optIn = true): void {
  writeText(join(repo, OPT_IN_CORE), '# core\n');
  writeText(
    join(repo, '.github/idd/config.json'),
    optIn ? OPT_IN_CONFIG : '{}\n',
  );
  writeText(join(repo, CHECK_MIRROR_SKILL), '# mirror\n');
  writeText(join(repo, CHECK_SHIPPED_SKILL), '# skill\n');
}

/** Commits the base and publishes it as the default branch; returns its SHA. */
function publishCheckBase(repo: string): string {
  writeCheckBase(repo);
  const tip = commitAllAt(repo, 'base');
  publishDefault(repo, tip);
  return tip;
}

/** A fresh repository under a temporary root, built by `build`. */
function checkFixture(build: (repo: string) => void): {
  repo: string;
  cleanup: () => void;
} {
  const root = mkdtempSync(join(tmpdir(), 'b5585-'));
  const repo = join(root, 'repo');
  mkdirSync(repo, { recursive: true });
  optInGit(repo, ['init', '--quiet']);
  try {
    build(repo);
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
  return {
    repo: realpathSync(repo),
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** The in-process result for one fixture; `build` records commits in `shas`. */
function checkScenario(
  build: (repo: string, shas: Record<string, string>) => void,
): { result: unknown; shas: Record<string, string> } {
  const shas: Record<string, string> = {};
  const fixture = checkFixture((repo) => build(repo, shas));
  try {
    return { result: checkRepositoryInstructions(fixture.repo), shas };
  } finally {
    fixture.cleanup();
  }
}

/**
 * The branch-point fixture: the default branch moves past the branch point
 * with a `skills/` change, and the checkout is the branch point.
 */
function checkBranchPoint(
  repo: string,
  shas: Record<string, string>,
  optIn: boolean,
): void {
  writeCheckBase(repo, optIn);
  shas.point = commitAllAt(repo, 'point');
  writeText(join(repo, 'skills/s/extra.md'), 'x\n');
  shas.tip = commitAllAt(repo, 'tip');
  publishDefault(repo, shas.tip);
  optInGit(repo, ['checkout', '-q', '--detach', shas.point]);
}

test('#5585 match at the default-branch commit', () => {
  const { result, shas } = checkScenario((repo, s) => {
    s.tip = publishCheckBase(repo);
  });
  assert.deepEqual(result, {
    verdict: 'match',
    commit: shas.tip,
    defaultCommit: shas.tip,
  });
});

for (const [name, config] of [
  ['a configuration without the opt-in', '{}\n'],
  ['no configuration file', null],
] as const) {
  test(`#5585 match at the default-branch commit with ${name}`, () => {
    // The one gate condition the check drops: the default branch's own
    // configuration need not opt in.
    const { result, shas } = checkScenario((repo, s) => {
      writeCheckBase(repo, false);
      const configPath = join(repo, '.github/idd/config.json');
      if (config === null) rmSync(configPath);
      else writeText(configPath, config);
      s.tip = commitAllAt(repo, 'base');
      publishDefault(repo, s.tip);
    });
    assert.deepEqual(result, {
      verdict: 'match',
      commit: shas.tip,
      defaultCommit: shas.tip,
    });
  });
}

test('#5585 match at the branch point when the default branch moved past it', () => {
  const { result, shas } = checkScenario((repo, s) =>
    checkBranchPoint(repo, s, true),
  );
  assert.notEqual(shas.point, shas.tip);
  assert.deepEqual(result, {
    verdict: 'match',
    commit: shas.point,
    defaultCommit: shas.tip,
  });
});

test('#5585 mismatch when the branch point does not opt in', () => {
  // The same history as the branch-point match, except for the branch
  // point's own configuration (the gate's #5496 8e rule).
  const { result, shas } = checkScenario((repo, s) =>
    checkBranchPoint(repo, s, false),
  );
  assert.deepEqual(result, {
    verdict: 'mismatch',
    commit: null,
    defaultCommit: shas.tip,
  });
});

for (const path of [OPT_IN_CORE, CHECK_MIRROR_SKILL, CHECK_SHIPPED_SKILL]) {
  test(`#5585 mismatch for a committed branch change to ${path}`, () => {
    const { result, shas } = checkScenario((repo, s) => {
      s.tip = publishCheckBase(repo);
      optInGit(repo, ['checkout', '-q', '-b', 'issue']);
      writeText(join(repo, path), '# changed\n');
      commitAllAt(repo, 'issue work');
    });
    assert.deepEqual(result, {
      verdict: 'mismatch',
      commit: null,
      defaultCommit: shas.tip,
    });
  });
}

for (const [name, path, untracked] of [
  ['an uncommitted edit', OPT_IN_CORE, false],
  ['an untracked file', '.github/instructions/new.instructions.md', true],
  ['an uncommitted edit', CHECK_SHIPPED_SKILL, false],
  ['an untracked file', 'skills/s/new.md', true],
] as const) {
  test(`#5585 mismatch for ${name} at ${path}`, () => {
    const { result, shas } = checkScenario((repo, s) => {
      s.tip = publishCheckBase(repo);
      writeText(join(repo, path), '# local\n');
      const status = optInGit(repo, [
        'status',
        '--porcelain',
        '--untracked-files=all',
        '--',
        path,
      ]);
      assert.equal(status.startsWith('??'), untracked, status);
    });
    assert.deepEqual(result, {
      verdict: 'mismatch',
      commit: null,
      defaultCommit: shas.tip,
    });
  });
}

test('#5585 mismatch when the instructions match one candidate and the skills the other', () => {
  const { result, shas } = checkScenario((repo, s) => {
    writeCheckBase(repo);
    s.point = commitAllAt(repo, 'point');
    optInGit(repo, ['checkout', '-q', '-b', 'issue']);
    writeText(join(repo, CHECK_SHIPPED_SKILL), '# skill v2\n');
    commitAllAt(repo, 'issue skills');
    optInGit(repo, ['checkout', '-q', '-b', 'mainline', s.point]);
    writeText(join(repo, OPT_IN_CORE), '# core v2\n');
    writeText(join(repo, CHECK_SHIPPED_SKILL), '# skill v2\n');
    s.tip = commitAllAt(repo, 'tip');
    publishDefault(repo, s.tip);
    optInGit(repo, ['checkout', '-q', 'issue']);
  });
  assert.deepEqual(result, {
    verdict: 'mismatch',
    commit: null,
    defaultCommit: shas.tip,
  });
});

test('#5585 mismatch when the only merge base is off the first-parent history', () => {
  // The checkout is a second-parent commit of a default-branch merge (the
  // gate's #5496 8c shape), so its merge base with the tip is not a candidate.
  const { result, shas } = checkScenario((repo, s) => {
    writeCheckBase(repo);
    const base = commitAllAt(repo, 'base');
    optInGit(repo, ['checkout', '-q', '-b', 'side']);
    writeText(join(repo, 'skills/s/side.md'), 's\n');
    s.side = commitAllAt(repo, 'side');
    optInGit(repo, ['checkout', '-q', '-b', 'mainline', base]);
    writeText(join(repo, 'skills/s/main.md'), 'm\n');
    commitAllAt(repo, 'main work');
    optInGit(repo, ['merge', '--no-ff', '-q', 'side', '-m', 'merge side']);
    s.tip = optInGit(repo, ['rev-parse', 'HEAD']).trim();
    publishDefault(repo, s.tip);
    optInGit(repo, ['checkout', '-q', '--detach', s.side]);
  });
  assert.deepEqual(result, {
    verdict: 'mismatch',
    commit: null,
    defaultCommit: shas.tip,
  });
});

test('#5585 unknown for a missing refs/remotes/origin/HEAD', () => {
  const { result } = checkScenario((repo) => {
    writeCheckBase(repo);
    commitAllAt(repo, 'base');
  });
  assert.deepEqual(result, {
    verdict: 'unknown',
    commit: null,
    defaultCommit: null,
  });
});

test('#5585 unknown for a symlink in the checkout under skills/', () => {
  const { result, shas } = checkScenario((repo, s) => {
    s.tip = publishCheckBase(repo);
    symlinkSync('SKILL.md', join(repo, 'skills/s/link.md'));
  });
  assert.deepEqual(result, {
    verdict: 'unknown',
    commit: null,
    defaultCommit: shas.tip,
  });
});

test('#5585 unknown for a directory outside a Git work tree', () => {
  const outside = mkdtempSync(join(tmpdir(), 'b5585-outside-'));
  try {
    assert.deepEqual(checkRepositoryInstructions(realpathSync(outside)), {
      verdict: 'unknown',
      commit: null,
      defaultCommit: null,
    });
  } finally {
    rmSync(outside, { recursive: true, force: true });
  }
});

/** Runs the built CLI from `cwd` and parses its one JSON object. */
function runCheckCli(
  cwd: string,
  env: NodeJS.ProcessEnv = process.env,
  args: string[] = [],
): { status: number | null; stdout: string; json: unknown } {
  const run = spawnSync(process.execPath, [CHECK_CLI, ...args], {
    cwd,
    env,
    encoding: 'utf8',
  });
  return {
    status: run.status,
    stdout: run.stdout,
    json: JSON.parse(run.stdout),
  };
}

/** A matching fixture and a mismatching one, for the CLI tests. */
function withCheckFixtures(
  body: (fixtures: { match: string; mismatch: string }) => void,
): void {
  const match = checkFixture((repo) => {
    publishCheckBase(repo);
  });
  try {
    const mismatch = checkFixture((repo) => {
      publishCheckBase(repo);
      writeText(join(repo, CHECK_SHIPPED_SKILL), '# local\n');
    });
    try {
      body({ match: match.repo, mismatch: mismatch.repo });
    } finally {
      mismatch.cleanup();
    }
  } finally {
    match.cleanup();
  }
}

test('#5585 CLI exits 0, 1, and 2 for match, mismatch, and unknown, and 2 for an unknown flag', () => {
  withCheckFixtures(({ match, mismatch }) => {
    const unknown = checkFixture((repo) => {
      writeCheckBase(repo);
      commitAllAt(repo, 'base');
    });
    try {
      for (const [cwd, status, verdict] of [
        [match, 0, 'match'],
        [mismatch, 1, 'mismatch'],
        [unknown.repo, 2, 'unknown'],
      ] as const) {
        const run = runCheckCli(cwd);
        assert.equal(run.status, status, run.stdout);
        assert.equal((run.json as { verdict: string }).verdict, verdict);
      }
      const bogus = runCheckCli(match, process.env, ['--bogus']);
      assert.equal(bogus.status, 2, bogus.stdout);
      assert.deepEqual(bogus.json, {
        verdict: 'unknown',
        commit: null,
        defaultCommit: null,
      });
    } finally {
      unknown.cleanup();
    }
  });
});

test('#5585 CLI gives the same result from a subdirectory of the checkout', () => {
  withCheckFixtures(({ match, mismatch }) => {
    for (const repo of [match, mismatch]) {
      assert.deepEqual(
        runCheckCli(join(repo, 'skills/s')).json,
        runCheckCli(repo).json,
      );
    }
  });
});

test('#5585 CLI ignores each inherited pathspec variable', () => {
  // GIT_GLOB_PATHSPECS and GIT_ICASE_PATHSPECS make `ls-tree -- <dir>` fail,
  // so those runs catch a runner that keeps them. The other two change
  // nothing for these reads; the GIT_DIR test below covers the stripping.
  withCheckFixtures(({ match, mismatch }) => {
    for (const repo of [match, mismatch]) {
      const expected = runCheckCli(repo).json;
      for (const variable of CHECK_PATHSPEC_VARIABLES) {
        assert.deepEqual(
          runCheckCli(repo, { ...process.env, [variable]: '1' }).json,
          expected,
          variable,
        );
      }
    }
  });
});

test('#5585 CLI ignores GIT_DIR and GIT_WORK_TREE that point at another repository', () => {
  withCheckFixtures(({ match }) => {
    // The decoy has no origin HEAD, so it would report unknown.
    const decoy = checkFixture((repo) => {
      writeCheckBase(repo);
      commitAllAt(repo, 'decoy');
    });
    try {
      assert.equal(
        (runCheckCli(decoy.repo).json as { verdict: string }).verdict,
        'unknown',
      );
      assert.deepEqual(
        runCheckCli(match, {
          ...process.env,
          GIT_DIR: join(decoy.repo, '.git'),
          GIT_WORK_TREE: decoy.repo,
        }).json,
        runCheckCli(match).json,
      );
    } finally {
      decoy.cleanup();
    }
  });
});

test('#5585 CLI output does not depend on IDD user-global state', () => {
  // The check reads neither file; this guards against a later change that
  // would make it read either one.
  withCheckFixtures(({ match }) => {
    const box = sandbox();
    try {
      const env = { ...process.env, ...box.env };
      const control = runCheckCli(match, env);
      writeText(
        join(box.env.XDG_DATA_HOME as string, 'idd-skill', 'receipt.json'),
        '{corrupt',
      );
      writeText(
        join(box.env.XDG_CONFIG_HOME as string, 'idd-skill', 'config.json'),
        '{broken',
      );
      const planted = runCheckCli(match, env);
      assert.equal(planted.status, control.status);
      assert.equal(planted.stdout, control.stdout);
      assert.equal((planted.json as { verdict: string }).verdict, 'match');
    } finally {
      box.cleanup();
    }
  });
});
