import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runGate } from '../src/scripts/claimed-push.mts';
import {
  DEFAULT_STALL_WINDOW_MS,
  isLocalPathRemote,
  preflight,
  runWatchdog,
} from '../src/scripts/pre-push-watchdog.mts';
import { trackTempDirectories } from './temp-fixtures.mts';

const makeTempDir = trackTempDirectories();

// #5413: the watchdog ends a silent pre-push gate and reports where it stopped.
// The commands below run through the shell, as the Windows gate does, and use
// only `node -e` so that the test does not depend on a particular toolchain.
const NODE = `"${process.execPath}"`;

function sandbox(): string {
  return makeTempDir(join(tmpdir(), 'pre-push-watchdog-'));
}

test('a child that prints once and then stays silent is ended and reported as stalled (#5413)', async () => {
  const cwd = sandbox();
  const result = await runWatchdog({
    command: `${NODE} -e "console.log('last-line-before-stall'); setInterval(() => {}, 1000)"`,
    cwd,
    stallWindowMs: 200,
  });
  assert.equal(result.kind, 'stalled');
  assert.equal(result.stalled, true);
  assert.equal(result.status, null);
  assert.equal(result.lastOutputLine, 'last-line-before-stall');
  assert.notEqual(result.lastOutputAt, null);
});

test('a child that writes at intervals shorter than the window completes with its status unchanged (#5413)', async () => {
  const cwd = sandbox();
  const result = await runWatchdog({
    command: `${NODE} -e "let n = 0; const t = setInterval(() => { console.log('tick ' + n); if (++n >= 10) { clearInterval(t); process.exit(3); } }, 100)"`,
    cwd,
    stallWindowMs: 5000,
  });
  assert.equal(result.kind, 'completed');
  assert.equal(result.stalled, false);
  assert.equal(result.status, 3);
});

test('the direct gate path runs through the watchdog and returns the gate status (#5413)', () => {
  const cwd = sandbox();
  const result = runGate({
    kind: 'gate',
    command: `${NODE} -e "console.log('gate-ran'); process.exit(4)"`,
    cwd,
    admission: false,
  });
  assert.equal(result.status, 4);
  assert.equal(result.stalled, undefined);
});

test('the default stall window is sixty minutes (#5413)', () => {
  assert.equal(DEFAULT_STALL_WINDOW_MS, 3_600_000);
});

test('the preflight passes the long temp path in TEMP and TMP (#5413)', () => {
  const cwd = sandbox();
  const expected = realpathSync.native(tmpdir());
  const result = preflight(cwd, {});
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.env.TEMP, expected);
  assert.equal(result.env.TMP, expected);
  assert.equal(result.env.TEMP?.includes('~'), false, result.env.TEMP);
});

test('the preflight refuses a local-path origin and names the fix (#5413)', () => {
  const cwd = sandbox();
  initRepo(cwd, '/srv/repos/mirror.git');
  const result = preflight(cwd, {});
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.reason, /git remote set-url origin/);
});

test('the preflight passes a GitHub origin (#5413)', () => {
  const cwd = sandbox();
  initRepo(cwd, 'https://github.com/kurone-kito/idd-skill.git');
  assert.equal(preflight(cwd, {}).ok, true);
});

test('the preflight passes a repository with no origin (#5413)', () => {
  const cwd = sandbox();
  initRepo(cwd, null);
  assert.equal(preflight(cwd, {}).ok, true);
});

test('the preflight passes a directory that is not a repository (#5413)', () => {
  const cwd = sandbox();
  assert.equal(preflight(cwd, {}).ok, true);
});

test('local-path remotes are recognized and network remotes are not (#5413)', () => {
  for (const local of [
    '/srv/repos/mirror.git',
    'C:/repos/mirror.git',
    'C:\\repos\\mirror.git',
    'file:///srv/repos/mirror.git',
    './mirror.git',
    '..\\mirror.git',
  ]) {
    assert.equal(isLocalPathRemote(local), true, local);
  }
  for (const network of [
    'https://github.com/kurone-kito/idd-skill.git',
    'ssh://git@github.com/kurone-kito/idd-skill.git',
    'git@github.com:kurone-kito/idd-skill.git',
  ]) {
    assert.equal(isLocalPathRemote(network), false, network);
  }
});

function initRepo(cwd: string, origin: string | null): void {
  mkdirSync(cwd, { recursive: true });
  writeFileSync(join(cwd, 'README.md'), 'fixture\n');
  const init = spawnSync('git', ['init', '-q'], { cwd });
  assert.equal(init.status, 0, String(init.stderr));
  if (origin !== null) {
    const add = spawnSync('git', ['remote', 'add', 'origin', origin], { cwd });
    assert.equal(add.status, 0, String(add.stderr));
  }
}
