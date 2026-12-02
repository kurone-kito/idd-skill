import assert from 'node:assert/strict';
import {
  execFileSync,
  type SpawnSyncReturns,
  spawn,
  spawnSync,
} from 'node:child_process';
import {
  chmodSync,
  copyFileSync,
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
  type Stats,
  statSync,
  symlinkSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir as nodeTmpdir } from 'node:os';
import {
  basename,
  dirname,
  isAbsolute,
  join,
  relative,
  resolve,
  sep,
} from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

import type {
  AutoDecisionRecord,
  ConfirmationIssueInput,
  ConfirmationIssueRead,
} from '../src/scripts/auto-decision-records.mts';
import {
  checkClaimLock,
  type PrimaryRecoveryLockMarker,
  recordGeneratedClaimTokens,
} from '../src/scripts/claim-lock.mts';
import type { TrustedAutoDecideSnapshot } from '../src/scripts/idd-config.mts';
import { parseLocalWorktreeList } from '../src/scripts/local-worktree-occupancy.mts';
import {
  assertRepositoryOverrideMatchesLocal,
  type ConfirmBlockRouting,
  cleanPreservedIgnoredFilesBeforeDestructiveRemoval,
  copyPathWithSafeSymlinks,
  countTaggedStashEntries,
  detectInProgressOperation,
  evaluatePrunableShortcut,
  extractDirtyEntries,
  extractDirtyPaths,
  extractIgnoredPaths,
  extractRecoveredClaim,
  hasWorkingTreeChanges,
  type IgnoredFileEntry,
  isAcceptedBlockReason,
  isPathContainedIn,
  isSafeRelativePath,
  type LocalGitCommandResult,
  type LocalWorktreeRecoveryDeps,
  normalizeGitWorktreePathForComparison,
  type PathPresence,
  parseArgs,
  pathFingerprintOnDisk,
  resolveDevelopmentBranchProduction,
  resolveEffectiveRealpath,
  runLocalGitCommand,
  runLocalWorktreeRecovery,
  splitPreservedCleanPaths,
  statSnapshotsAgree,
  submoduleStatusEntries,
} from '../src/scripts/local-worktree-recovery.mts';
import type { NoFollowDeps } from '../src/scripts/windows-nofollow.mts';
import {
  createDefaultEvidencePorts,
  type PreserveGuardFilesystem,
  type ProcPorts,
  type WalkEntry,
  type WalkPorts,
  type WorktreeRemnantEvidencePorts,
} from '../src/scripts/worktree-remnant-evidence.mts';
import { fixtureEnv, stubExecutable } from './test-utils.mts';

// The process temp directory can be the 8.3 short form on win32; resolve it
// so fixture roots match what git and realpathSync.native report (issue #5390).
const tmpdir = (): string => realpathSync.native(nodeTmpdir());

// git prints worktree paths with forward slashes on win32.
// Literal-text regex builder: escapes a path so it matches as plain text.
function escText(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
function rx(text: string): RegExp {
  return new RegExp(escText(text));
}

const gitPath = (p: string): string => p.replaceAll('\\', '/');

const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));

// ---------------------------------------------------------------------------
// Pure-function unit tests
// ---------------------------------------------------------------------------

test('copyPathWithSafeSymlinks materializes in-tree links and preserves external links', {
  // Windows does not expose a no-reparse open flag through Node's standard
  // fs API, so production code fails closed before copying regular files.
  skip: process.platform === 'win32',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-copy-'));
  const source = join(root, 'source');
  const destination = join(root, 'preserve', 'destination');
  const external = join(root, 'external.txt');
  try {
    mkdirSync(source);
    writeFileSync(join(source, 'inside.txt'), 'inside\n');
    writeFileSync(join(source, 'executable.sh'), '#!/bin/sh\n');
    chmodSync(join(source, 'executable.sh'), 0o755);
    writeFileSync(external, 'external\n');
    symlinkSync(join(source, 'inside.txt'), join(source, 'inside-link'));
    symlinkSync(external, join(source, 'external-link'));
    symlinkSync('../external.txt', join(source, 'external-relative-link'));

    copyPathWithSafeSymlinks(source, destination, source);
    rmSync(source, { recursive: true, force: true });

    assert.equal(
      lstatSync(join(destination, 'inside-link')).isSymbolicLink(),
      false,
    );
    assert.equal(
      readFileSync(join(destination, 'inside-link'), 'utf8'),
      'inside\n',
    );
    assert.equal(
      lstatSync(join(destination, 'executable.sh')).mode & 0o111,
      0o111,
    );
    assert.equal(
      lstatSync(join(destination, 'external-link')).isSymbolicLink(),
      true,
    );
    assert.equal(readlinkSync(join(destination, 'external-link')), external);
    assert.equal(
      lstatSync(join(destination, 'external-relative-link')).isSymbolicLink(),
      true,
    );
    assert.equal(
      readFileSync(join(destination, 'external-relative-link'), 'utf8'),
      'external\n',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A win32 helper substitute for the recovery copy: a fake System32 and script,
 * and a stub exec. `respond` receives the helper mode and its path arguments.
 */
function windowsRecoveryCopyShim(
  respond: (mode: string, paths: readonly string[]) => unknown,
): { deps: NoFollowDeps; calls: string[][]; cleanup: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-win-'));
  const system32 = join(root, 'System32', 'WindowsPowerShell', 'v1.0');
  mkdirSync(system32, { recursive: true });
  writeFileSync(join(system32, 'powershell.exe'), '');
  const scriptPath = join(root, 'windows-nofollow.ps1');
  writeFileSync(scriptPath, '');
  const calls: string[][] = [];
  const deps: NoFollowDeps = {
    platform: 'win32',
    env: { SystemRoot: root },
    scriptPath,
    execFile: ((file: string, args: readonly string[]) => {
      calls.push([file, ...args]);
      const at = args.indexOf(scriptPath);
      const mode = args[at + 1] ?? '';
      return JSON.stringify(respond(mode, args.slice(at + 2)));
    }) as never,
  };
  return {
    deps,
    calls,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

test('copyPathWithSafeSymlinks copies a regular file through the Windows helper without POSIX flags (issue #5316)', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-win-copy-'));
  const shim = windowsRecoveryCopyShim((mode, paths) => {
    assert.equal(mode, 'copy');
    const measured = lstatSync(paths[0] ?? '', { bigint: true });
    copyFileSync(paths[0] ?? '', paths[1] ?? '');
    return {
      ok: true,
      created: true,
      sourceVolume: Number(measured.dev),
      sourceIndex: String(measured.ino),
    };
  });
  try {
    const source = join(root, 'source.txt');
    const destination = join(root, 'preserve', 'destination.txt');
    mkdirSync(join(root, 'preserve'));
    writeFileSync(source, 'recovered bytes');
    copyPathWithSafeSymlinks(source, destination, source, [], {}, shim.deps);
    assert.equal(readFileSync(destination, 'utf8'), 'recovered bytes');
    assert.equal(shim.calls.length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
    shim.cleanup();
  }
});

test('copyPathWithSafeSymlinks refuses a Windows copy that read another file than the one measured (issue #5326)', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-identity-'));
  const shim = windowsRecoveryCopyShim(() => ({
    ok: true,
    created: true,
    sourceVolume: 1,
    sourceIndex: '1',
  }));
  try {
    const source = join(root, 'source.txt');
    const destination = join(root, 'destination.txt');
    writeFileSync(source, 'bytes');
    assert.throws(
      () =>
        copyPathWithSafeSymlinks(
          source,
          destination,
          source,
          [],
          {},
          shim.deps,
        ),
      /source changed before the copy read it/,
    );
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    shim.cleanup();
  }
});

test('copyPathWithSafeSymlinks refuses a Windows copy that reports no source identity (issue #5326)', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-no-identity-'));
  const shim = windowsRecoveryCopyShim(() => ({ ok: true, created: true }));
  try {
    const source = join(root, 'source.txt');
    const destination = join(root, 'destination.txt');
    writeFileSync(source, 'bytes');
    assert.throws(
      () =>
        copyPathWithSafeSymlinks(
          source,
          destination,
          source,
          [],
          {},
          shim.deps,
        ),
      /did not report the source identity/,
    );
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    shim.cleanup();
  }
});

test('copyPathWithSafeSymlinks refuses before any copy when no Windows helper applies (issue #5316)', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-refuse-'));
  try {
    const source = join(root, 'source.txt');
    const destination = join(root, 'destination.txt');
    writeFileSync(source, 'bytes');
    assert.throws(
      () =>
        copyPathWithSafeSymlinks(source, destination, source, [], {}, false),
      /requires platform-supported no-follow and nonblocking opens/,
    );
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('copyPathWithSafeSymlinks surfaces the Windows helper refusal for a link and copies nothing (issue #5316)', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-link-'));
  const shim = windowsRecoveryCopyShim(() => ({
    ok: false,
    reason: 'refusing: final component is a reparse point',
  }));
  try {
    const source = join(root, 'source.txt');
    const destination = join(root, 'destination.txt');
    writeFileSync(source, 'bytes');
    assert.throws(
      () =>
        copyPathWithSafeSymlinks(
          source,
          destination,
          source,
          [],
          {},
          shim.deps,
        ),
      /reparse point/,
    );
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
    shim.cleanup();
  }
});

test('copyPathWithSafeSymlinks keeps exact executable bits under any umask', {
  // See the platform note on the materialization test above.
  skip: process.platform === 'win32',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-copy-umask-'));
  const sourceModes = [0o755, 0o750, 0o711, 0o700, 0o644, 0o600];
  // The 0o000 umask passes with or without the fix: it only guards that a
  // copy never gains group or other read/write bits. The restrictive masks
  // are the regression guard for the lost execute bits.
  const maskValues = [0o077, 0o027, 0o022, 0o000];
  // Read the mask without the deprecated no-argument call: setting one
  // returns the previous mask, which is put straight back.
  const previousUmask = process.umask(0);
  process.umask(previousUmask);
  try {
    for (const umask of maskValues) {
      const label = umask.toString(8).padStart(4, '0');
      const source = join(root, `source-${label}`);
      const destination = join(root, `preserve-${label}`);
      // Build the fixture first. chmodSync ignores the umask, so each source
      // mode is exact, and the umask only changes around the copy itself.
      mkdirSync(source);
      for (const mode of sourceModes) {
        const file = join(source, `mode-${mode.toString(8)}`);
        writeFileSync(file, `mode ${mode.toString(8)}\n`);
        chmodSync(file, mode);
      }

      process.umask(umask);
      try {
        copyPathWithSafeSymlinks(source, destination, source);
      } finally {
        process.umask(previousUmask);
      }

      for (const mode of sourceModes) {
        const name = `mode-${mode.toString(8)}`;
        const where = `umask ${label}, source mode ${mode.toString(8)}`;
        const copied = lstatSync(join(destination, name)).mode;
        assert.equal(copied & 0o111, mode & 0o111, `${where}: executable bits`);
        assert.equal(copied & 0o066, 0, `${where}: group/other read/write`);
        assert.equal(
          copied & 0o777,
          0o600 | (mode & 0o111),
          `${where}: owner read/write plus the source execute bits`,
        );
        assert.equal(
          readFileSync(join(destination, name), 'utf8'),
          `mode ${mode.toString(8)}\n`,
          `${where}: contents`,
        );
      }
    }
  } finally {
    process.umask(previousUmask);
    rmSync(root, { recursive: true, force: true });
  }
});

test('copyPathWithSafeSymlinks materializes links into the enclosing worktree', {
  skip: process.platform === 'win32',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-copy-scope-'));
  const worktree = join(root, 'worktree');
  const scope = join(worktree, 'submodule');
  const gitDir = join(root, 'gitdir');
  const destination = join(root, 'preserve', 'shared-link');
  try {
    mkdirSync(scope, { recursive: true });
    mkdirSync(gitDir);
    writeFileSync(join(worktree, 'shared.txt'), 'shared\n');
    symlinkSync('../shared.txt', join(scope, 'link.txt'));

    copyPathWithSafeSymlinks(scope, destination, gitDir, [worktree, scope]);
    rmSync(worktree, { recursive: true, force: true });

    assert.equal(
      readFileSync(join(destination, 'link.txt'), 'utf8'),
      'shared\n',
    );
    assert.equal(
      lstatSync(join(destination, 'link.txt')).isSymbolicLink(),
      false,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('copyPathWithSafeSymlinks refuses a symlinked destination parent', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-copy-parent-'));
  const source = join(root, 'source.txt');
  const outside = join(root, 'outside');
  const destinationParent = join(root, 'preserve');
  try {
    writeFileSync(source, 'source\n');
    mkdirSync(outside);
    symlinkSync(outside, destinationParent);
    assert.throws(
      () => copyPathWithSafeSymlinks(source, join(destinationParent, 'copy')),
      /destination parent is not a real directory/,
    );
    assert.equal(existsSync(join(outside, 'copy')), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('copyPathWithSafeSymlinks replaces a destination leaf symlink safely', {
  // See the platform note on the materialization test above.
  skip: process.platform === 'win32',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-copy-leaf-'));
  const source = join(root, 'source.txt');
  const outside = join(root, 'outside.txt');
  const destination = join(root, 'preserve', 'copy.txt');
  try {
    writeFileSync(source, 'source\n');
    writeFileSync(outside, 'outside\n');
    mkdirSync(join(root, 'preserve'));
    symlinkSync(outside, destination);

    copyPathWithSafeSymlinks(source, destination);

    assert.equal(lstatSync(destination).isSymbolicLink(), false);
    assert.equal(readFileSync(destination, 'utf8'), 'source\n');
    assert.equal(readFileSync(outside, 'utf8'), 'outside\n');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('copyPathWithSafeSymlinks refuses special files before copying', {
  // `mkfifo` is a POSIX utility; Windows has no equivalent fixture in this
  // test environment, while the production guard is covered by the POSIX CI.
  skip: process.platform === 'win32',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-copy-special-'));
  const source = join(root, 'source.pipe');
  const destination = join(root, 'preserve', 'copy');
  try {
    execFileSync('mkfifo', [source]);
    assert.throws(
      () => copyPathWithSafeSymlinks(source, destination),
      /unsupported special file in recovery source/,
    );
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('copyPathWithSafeSymlinks refuses a directory outside declared source roots', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-copy-root-'));
  const source = join(root, 'source');
  const declaredRoot = join(root, 'declared');
  const destination = join(root, 'preserve', 'destination');
  try {
    mkdirSync(source);
    mkdirSync(declaredRoot);
    writeFileSync(join(source, 'outside.txt'), 'outside\n');
    assert.throws(
      () => copyPathWithSafeSymlinks(source, destination, declaredRoot),
      /source directory escaped the declared roots during copy/,
    );
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pathFingerprintOnDisk does not follow a symlink outside the removed root', {
  // The external target is a fifo. Walking it fails closed; preserving the
  // link must not. Windows has no mkfifo fixture here.
  skip: process.platform === 'win32',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-fp-external-'));
  const sourceRoot = join(root, 'worktree');
  const external = join(root, 'external');
  try {
    mkdirSync(sourceRoot);
    mkdirSync(external);
    execFileSync('mkfifo', [join(external, 'pipe')]);
    writeFileSync(join(external, 'data.txt'), 'one\n');
    symlinkSync(external, join(sourceRoot, 'link'));
    const first = pathFingerprintOnDisk(join(sourceRoot, 'link'), [sourceRoot]);
    assert.notEqual(first, null);
    writeFileSync(join(external, 'data.txt'), 'two\n');
    assert.equal(
      pathFingerprintOnDisk(join(sourceRoot, 'link'), [sourceRoot]),
      first,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('pathFingerprintOnDisk includes a symlink target inside the removed root', {
  skip: process.platform === 'win32',
}, () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-fp-internal-'));
  const sourceRoot = join(root, 'worktree');
  try {
    mkdirSync(sourceRoot);
    writeFileSync(join(sourceRoot, 'inside.txt'), 'one\n');
    symlinkSync('inside.txt', join(sourceRoot, 'link'));
    const first = pathFingerprintOnDisk(join(sourceRoot, 'link'), [sourceRoot]);
    writeFileSync(join(sourceRoot, 'inside.txt'), 'two\n');
    const second = pathFingerprintOnDisk(join(sourceRoot, 'link'), [
      sourceRoot,
    ]);
    assert.notEqual(first, null);
    assert.notEqual(second, first);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('copyPathWithSafeSymlinks refuses a regular file outside declared source roots', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-copy-file-root-'));
  const source = join(root, 'source.txt');
  const declaredRoot = join(root, 'declared');
  const destination = join(root, 'preserve', 'copy.txt');
  try {
    writeFileSync(source, 'outside\n');
    mkdirSync(declaredRoot);
    assert.throws(
      () => copyPathWithSafeSymlinks(source, destination, declaredRoot),
      /source file escaped the declared roots during copy/,
    );
    assert.equal(existsSync(destination), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery refuses malformed local config before default-branch lookup', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-config-'));
  try {
    mkdirSync(join(root, '.github/idd'), { recursive: true });
    writeFileSync(join(root, '.github/idd/config.json'), '{broken');
    assert.throws(
      () =>
        resolveDevelopmentBranchProduction(
          { owner: 'owner', repo: 'repo' },
          root,
        ),
      /could not read .*config\.json/,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery refuses a regular .github before the live default-branch lookup (#5406)', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-github-file-'));
  try {
    writeFileSync(join(root, '.github'), 'a regular file, not a directory');
    const configPath = join(root, '.github', 'idd', 'config.json');
    assert.throws(
      () =>
        resolveDevelopmentBranchProduction(
          { owner: 'owner', repo: 'repo' },
          root,
        ),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes('could not read') &&
        error.message.includes(configPath),
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery rejects an owner/repo override for another local repository', () => {
  assert.throws(
    () =>
      assertRepositoryOverrideMatchesLocal(
        { owner: 'other-owner', repo: 'other-repo' },
        { owner: 'local-owner', repo: 'local-repo' },
      ),
    /do not match the local repository/,
  );
  assert.doesNotThrow(() =>
    assertRepositoryOverrideMatchesLocal(
      { owner: 'LOCAL-OWNER', repo: 'LOCAL-REPO' },
      { owner: 'local-owner', repo: 'local-repo' },
    ),
  );
});

test('parseArgs rejects issue numbers that are not safe positive integers', () => {
  assert.equal(
    parseArgs(['--issue', '3536', '--worktree', resolve('/repo/linked')]).issue,
    3536,
  );
  assert.equal(
    parseArgs([
      '--issue',
      String(Number.MAX_SAFE_INTEGER),
      '--worktree',
      resolve('/repo/linked'),
    ]).issue,
    Number.MAX_SAFE_INTEGER,
  );
  assert.equal(
    parseArgs([
      '--issue',
      '9007199254740992',
      '--worktree',
      resolve('/repo/linked'),
    ]).issue,
    null,
  );
  assert.equal(
    parseArgs([
      '--issue',
      '999999999999999999999',
      '--worktree',
      resolve('/repo/linked'),
    ]).issue,
    null,
  );
});

test('isAcceptedBlockReason accepts only the two §LWR step 1 prefixes', () => {
  assert.equal(
    isAcceptedBlockReason('stale-claim-local-worktree-occupied'),
    true,
  );
  assert.equal(
    isAcceptedBlockReason('released-claim-local-worktree-unreadable'),
    true,
  );
  assert.equal(isAcceptedBlockReason('active-claim-non-stale'), false);
  assert.equal(isAcceptedBlockReason('legacy-absent'), false);
});

test('extractRecoveredClaim prefers active_claim, falls back to evidence.released_claim', () => {
  assert.deepEqual(
    extractRecoveredClaim({
      state: 'local_worktree_occupied',
      reason: 'stale-claim-local-worktree-occupied',
      active_claim: { claim_id: 'claim-a', branch: 'issue/1-task' },
    }),
    { claimId: 'claim-a', branch: 'issue/1-task' },
  );
  assert.deepEqual(
    extractRecoveredClaim({
      state: 'local_worktree_occupied',
      reason: 'released-claim-local-worktree-occupied',
      active_claim: null,
      evidence: {
        released_claim: { claim_id: null, branch: 'issue/2-task' },
      },
    }),
    { claimId: null, branch: 'issue/2-task' },
  );
  assert.deepEqual(
    extractRecoveredClaim({
      state: 'local_worktree_occupied',
      reason: 'stale-claim-local-worktree-occupied',
      active_claim: null,
    }),
    { claimId: null, branch: null },
  );
});

test('hasWorkingTreeChanges ignores only `!!`-prefixed (ignored) lines', () => {
  assert.equal(hasWorkingTreeChanges(''), false);
  assert.equal(hasWorkingTreeChanges('!! node_modules/\n'), false);
  assert.equal(hasWorkingTreeChanges(' M tracked.txt\n'), true);
  assert.equal(hasWorkingTreeChanges('?? untracked.txt\n'), true);
});

test('extractIgnoredPaths reads only `!! `-prefixed lines', () => {
  assert.deepEqual(
    extractIgnoredPaths(
      ' M tracked.txt\n!! .env\n?? untracked.txt\n!! dist/\n',
    ),
    ['.env', 'dist/'],
  );
  assert.deepEqual(extractIgnoredPaths(''), []);
});

test('extractIgnoredPaths decodes quoted and NUL-delimited porcelain paths', () => {
  assert.deepEqual(
    extractIgnoredPaths('!! "caf\\303\\251.tmp"\n!! plain.tmp\n'),
    ['café.tmp', 'plain.tmp'],
  );
  assert.deepEqual(
    extractIgnoredPaths('!! unicode-\u00e9.tmp\0!! "tab\\tname.tmp"\0'),
    ['unicode-é.tmp', '"tab\\tname.tmp"'],
  );
  assert.deepEqual(extractIgnoredPaths('!! "tab\\tname.tmp"\n'), [
    'tab\tname.tmp',
  ]);
});

test('countTaggedStashEntries counts only entries whose final message is the tag', () => {
  const stashList = [
    'stash@{0}: On issue/1-task: idd-lwr claim-x',
    'stash@{1}: On main: unrelated',
    'stash@{2}: On issue/1-task: idd-lwr claim-x',
  ].join('\n');
  assert.equal(countTaggedStashEntries(stashList, 'idd-lwr claim-x'), 2);
  assert.equal(countTaggedStashEntries('', 'idd-lwr claim-x'), 0);
  assert.equal(
    countTaggedStashEntries(
      'stash@{0}: On issue/1-task: idd-lwr claim-x2\n',
      'idd-lwr claim-x',
    ),
    0,
    'a claim-id prefix must not count as this recovery attempt',
  );
});

test('evaluatePrunableShortcut requires prunable + absent + unlocked + matching branch', () => {
  const pathExists = (p: string) => p === resolve('/present');
  const base = {
    path: resolve('/gone'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  assert.equal(
    evaluatePrunableShortcut(
      [base],
      resolve('/gone'),
      'issue/1-task',
      pathExists,
    ).eligible,
    true,
  );
  assert.equal(
    evaluatePrunableShortcut(
      [{ ...base, locked: true }],
      resolve('/gone'),
      'issue/1-task',
      pathExists,
    ).eligible,
    false,
    'a locked prunable-absent record must never be shortcut',
  );
  assert.equal(
    evaluatePrunableShortcut(
      [{ ...base, path: resolve('/present') }],
      resolve('/present'),
      'issue/1-task',
      pathExists,
    ).eligible,
    false,
    'present-on-disk must never be shortcut',
  );
  assert.equal(
    evaluatePrunableShortcut(
      [{ ...base, branchRef: 'refs/heads/other-branch' }],
      resolve('/gone'),
      'issue/1-task',
      pathExists,
    ).eligible,
    false,
    'an unrelated matching branch must never be shortcut',
  );
  assert.equal(
    evaluatePrunableShortcut(
      [base],
      resolve('/nonexistent-record'),
      'issue/1-task',
      pathExists,
    ).eligible,
    false,
  );
});

test('evaluatePrunableShortcut fails closed on a detached record, even prunable+absent+unlocked (C1 finding)', () => {
  // inspectLocalWorktreeBranch (local-worktree-occupancy.mts) can never
  // resolve a detached record's branch once its path is already absent --
  // its own resolveDetachedBranch sequencer lookup needs to read files at
  // that path. It always treats this shape as blocking/unreadable, so the
  // shortcut must never authorize a force-remove here either, regardless of
  // whether the branch happens to be unresolvable rather than genuinely
  // unrelated.
  const pathExists = () => false;
  const detachedRecord = {
    path: resolve('/gone'),
    branchRef: null,
    detached: true,
    bare: false,
    locked: false,
    prunable: true,
  };
  assert.equal(
    evaluatePrunableShortcut(
      [detachedRecord],
      resolve('/gone'),
      'issue/1-task',
      pathExists,
    ).eligible,
    false,
  );
});

test('evaluatePrunableShortcut fails closed when the requested branch is unknown', () => {
  const record = {
    path: resolve('/gone'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  assert.equal(
    evaluatePrunableShortcut([record], resolve('/gone'), null, () => false)
      .eligible,
    false,
  );
});

test('evaluatePrunableShortcut fails closed when the target path is unreadable', () => {
  const record = {
    path: resolve('/restricted/gone'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const presence: PathPresence = 'unknown';
  const verdict = evaluatePrunableShortcut(
    [record],
    record.path,
    'issue/1-task',
    () => false,
    () => presence,
  );
  assert.equal(verdict.eligible, false);
  assert.match(verdict.reason, /unknown/);
});

test('normalizes Git forward-slash worktree paths only for Windows comparisons', () => {
  assert.equal(
    normalizeGitWorktreePathForComparison('C:/repo/linked', '\\'),
    'C:/repo/linked',
  );
  assert.equal(
    normalizeGitWorktreePathForComparison('C:\\repo\\linked', '\\'),
    'C:/repo/linked',
  );
  assert.equal(
    normalizeGitWorktreePathForComparison('/repo/with\\backslash', '/'),
    '/repo/with\\backslash',
  );
});

test('detectInProgressOperation reads orig-head for an in-progress rebase, not HEAD', () => {
  const runGit = (argv: string[]): LocalGitCommandResult => {
    if (argv[0] === 'rev-parse' && argv.includes('MERGE_HEAD')) {
      return { ok: false, status: 1, stdout: '', stderr: '' };
    }
    if (argv[0] === 'rev-parse' && argv.includes('--git-path')) {
      if (argv.includes('rebase-merge')) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/.git/rebase-merge')}\n`,
          stderr: '',
        };
      }
      return { ok: true, status: 0, stdout: 'rebase-apply\n', stderr: '' };
    }
    return { ok: true, status: 0, stdout: 'replay-tip-sha\n', stderr: '' };
  };
  const pathExists = (p: string) => p === resolve('/repo/.git/rebase-merge');
  const readFile = (p: string) =>
    p === resolve('/repo/.git/rebase-merge/orig-head')
      ? 'orig-head-sha\n'
      : null;
  const result = detectInProgressOperation(
    resolve('/repo'),
    runGit,
    pathExists,
    readFile,
  );
  assert.deepEqual(result, { kind: 'rebase', tipSha: 'orig-head-sha' });
});

test('detectInProgressOperation reports null when nothing is in progress', () => {
  const runGit = (): LocalGitCommandResult => ({
    ok: false,
    status: 1,
    stdout: '',
    stderr: '',
  });
  const result = detectInProgressOperation(
    resolve('/repo'),
    runGit,
    () => false,
    () => null,
  );
  assert.equal(result, null);
});

test('detectInProgressOperation fails closed when rebase metadata is unreadable', () => {
  const runGit = (argv: string[]): LocalGitCommandResult => {
    if (
      argv[0] === 'rev-parse' &&
      (argv.includes('MERGE_HEAD') || argv.includes('CHERRY_PICK_HEAD'))
    ) {
      return { ok: false, status: 1, stdout: '', stderr: '' };
    }
    if (
      argv[0] === 'rev-parse' &&
      argv.includes('--git-path') &&
      argv.includes('rebase-merge')
    ) {
      return {
        ok: true,
        status: 0,
        stdout: `${resolve('/repo/.git/rebase-merge')}\n`,
        stderr: '',
      };
    }
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const result = detectInProgressOperation(
    resolve('/repo'),
    runGit,
    () => false,
    () => null,
    () => 'unknown',
  );
  assert.deepEqual(result, { kind: 'rebase', tipSha: null });
});

for (const operationCase of [
  { kind: 'merge', marker: 'MERGE_HEAD' },
  { kind: 'cherry-pick', marker: 'CHERRY_PICK_HEAD' },
] as const) {
  test(`detectInProgressOperation fails closed when ${operationCase.kind} metadata is present but unreadable`, () => {
    const markerPath = join(resolve('/repo/.git'), operationCase.marker);
    const runGit = (argv: string[]): LocalGitCommandResult => {
      if (argv[0] === 'rev-parse' && argv.includes(operationCase.marker)) {
        if (argv.includes('--git-path')) {
          return {
            ok: true,
            status: 0,
            stdout: `${markerPath}\n`,
            stderr: '',
          };
        }
        return { ok: false, status: 1, stdout: '', stderr: '' };
      }
      if (argv[0] === 'rev-parse' && argv.includes('--git-path')) {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return { ok: false, status: 1, stdout: '', stderr: '' };
    };
    const result = detectInProgressOperation(
      resolve('/repo'),
      runGit,
      () => false,
      () => null,
      (candidate) => (candidate === markerPath ? 'unknown' : 'absent'),
    );
    assert.deepEqual(result, { kind: operationCase.kind, tipSha: null });
  });
}

test('detectInProgressOperation fails closed when bisect metadata is unreadable', () => {
  const runGit = (argv: string[]): LocalGitCommandResult => {
    if (
      argv[0] === 'rev-parse' &&
      (argv.includes('MERGE_HEAD') || argv.includes('CHERRY_PICK_HEAD'))
    ) {
      return { ok: false, status: 1, stdout: '', stderr: '' };
    }
    if (
      argv[0] === 'rev-parse' &&
      argv.includes('--git-path') &&
      argv.includes('BISECT_LOG')
    ) {
      return {
        ok: true,
        status: 0,
        stdout: `${resolve('/repo/.git/BISECT_LOG')}\n`,
        stderr: '',
      };
    }
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const result = detectInProgressOperation(
    resolve('/repo'),
    runGit,
    () => false,
    () => null,
    () => 'unknown',
  );
  assert.deepEqual(result, { kind: 'bisect', tipSha: null });
});

test('submoduleStatusEntries parses a path containing spaces (Copilot review finding)', () => {
  const raw = [
    ' abc123def456abc123def456abc123def456abcd libs/my module (heads/main)',
    '-0000000000000000000000000000000000000000 uninit/sub with space',
    '+1111111111111111111111111111111111111111 dirty/no-space-path (heads/x)',
  ].join('\n');
  assert.deepEqual(submoduleStatusEntries(raw), [
    { status: ' ', path: 'libs/my module' },
    { status: '-', path: 'uninit/sub with space' },
    { status: '+', path: 'dirty/no-space-path' },
  ]);
});

test('extractDirtyPaths reads tracked/untracked paths, follows a rename arrow, and skips ignored lines', () => {
  const status = [
    ' M tracked.txt',
    '?? untracked.txt',
    'R  old.txt -> new.txt',
    ' M conflict -> target',
    '!! ignored.txt',
  ].join('\n');
  assert.deepEqual(extractDirtyPaths(status), [
    'tracked.txt',
    'untracked.txt',
    'new.txt',
    'conflict -> target',
  ]);
});

test('extractDirtyEntries preserves staged and unstaged status columns', () => {
  assert.deepEqual(
    extractDirtyEntries('M  staged-gitlink\n M dirty-submodule\n?? new.txt\n'),
    [
      { path: 'staged-gitlink', indexStatus: 'M', worktreeStatus: ' ' },
      { path: 'dirty-submodule', indexStatus: ' ', worktreeStatus: 'M' },
      { path: 'new.txt', indexStatus: '?', worktreeStatus: '?' },
    ],
  );
});

test('isSafeRelativePath rejects absolute paths and any `..` segment', () => {
  assert.equal(isSafeRelativePath('a/b.txt'), true);
  assert.equal(isSafeRelativePath(resolve('/etc/passwd')), false);
  assert.equal(isSafeRelativePath('../escape.txt'), false);
  assert.equal(isSafeRelativePath('a/../../escape.txt'), false);
  assert.equal(
    isSafeRelativePath('a\\..\\secret'),
    process.platform !== 'win32',
    'backslashes are separators only on Windows',
  );
  assert.equal(isSafeRelativePath(''), false);
});

test('isPathContainedIn is platform-portable, not a hardcoded `/`-prefix check (Copilot review finding)', () => {
  assert.equal(isPathContainedIn(resolve('/target'), resolve('/target')), true);
  assert.equal(
    isPathContainedIn(resolve('/target/sub'), resolve('/target')),
    true,
  );
  assert.equal(isPathContainedIn(resolve('/other'), resolve('/target')), false);
  // A sibling directory sharing a string prefix must never read as
  // "contained" -- the exact bug a bare `startsWith` check produces.
  assert.equal(
    isPathContainedIn(resolve('/target-sibling'), resolve('/target')),
    false,
  );
  assert.equal(
    isPathContainedIn(resolve('/target'), resolve('/target/sub')),
    false,
  );
  assert.equal(
    isPathContainedIn(resolve('/target/..backup'), resolve('/target')),
    true,
  );
  assert.equal(
    isPathContainedIn(resolve('/target/../other'), resolve('/target')),
    false,
  );
  assert.equal(
    isPathContainedIn('/target/safe\\..\\backup', resolve('/target')),
    true,
    'a backslash stays inside the target on both POSIX and Windows',
  );
});

test('resolveEffectiveRealpath walks up to the nearest existing ancestor and re-appends the missing suffix', () => {
  const fakeFs: Record<string, string> = {
    [resolve('/real/base')]: resolve('/real/base'),
  };
  const realpathOrNull = (p: string) => fakeFs[p] ?? null;
  // '/link' is a symlink resolving to '/real/base'; '/link/new/dir' does
  // not exist yet, so a plain realpath call on it returns null and would
  // previously skip the containment check entirely.
  fakeFs[resolve('/link')] = resolve('/real/base');
  assert.equal(
    resolveEffectiveRealpath(resolve('/link/new/dir'), realpathOrNull),
    resolve('/real/base/new/dir'),
  );
  assert.equal(
    resolveEffectiveRealpath(resolve('/link'), realpathOrNull),
    resolve('/real/base'),
  );
  assert.equal(
    resolveEffectiveRealpath(resolve('/nowhere/at/all'), realpathOrNull),
    null,
  );
});

test('submoduleStatusEntries keeps a parenthesized uninitialized submodule path intact (Codex review finding)', () => {
  // An uninitialized (`-`) entry never carries a trailing "(describe)"
  // suffix (there is nothing checked out to describe), so a path that
  // itself ends in a parenthesized component must not be stripped.
  const raw = '-0000000000000000000000000000000000000000 lib (foo)';
  assert.deepEqual(submoduleStatusEntries(raw), [
    { status: '-', path: 'lib (foo)' },
  ]);
  // An initialized entry's real describe suffix is still stripped.
  const initialized =
    ' abc123def456abc123def456abc123def456abcd lib (heads/main)';
  assert.deepEqual(submoduleStatusEntries(initialized), [
    { status: ' ', path: 'lib' },
  ]);
});

test('submoduleStatusEntries strips nested parentheses from an initialized describe suffix (Copilot review finding)', () => {
  const raw =
    ' abc123def456abc123def456abc123def456abcd lib (heads/feature(foo))';
  assert.deepEqual(submoduleStatusEntries(raw), [{ status: ' ', path: 'lib' }]);
});

test('submoduleStatusEntries accepts SHA-256 object ids (Copilot review finding)', () => {
  const sha256 = 'a'.repeat(64);
  assert.deepEqual(
    submoduleStatusEntries(` ${sha256} modules/sha256 (heads/main)`),
    [{ status: ' ', path: 'modules/sha256' }],
  );
});

test('detectInProgressOperation preserves the BISECT_START ref tip, not the mid-bisect HEAD (Codex review finding)', () => {
  const runGit = (argv: string[]): LocalGitCommandResult => {
    if (argv[0] === 'rev-parse' && argv.includes('MERGE_HEAD')) {
      return { ok: false, status: 1, stdout: '', stderr: '' };
    }
    if (argv[0] === 'rev-parse' && argv.includes('CHERRY_PICK_HEAD')) {
      return { ok: false, status: 1, stdout: '', stderr: '' };
    }
    if (argv[0] === 'rev-parse' && argv.includes('--git-path')) {
      if (argv.includes('BISECT_LOG')) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/.git/BISECT_LOG')}\n`,
          stderr: '',
        };
      }
      if (argv.includes('BISECT_START')) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/.git/BISECT_START')}\n`,
          stderr: '',
        };
      }
      return { ok: true, status: 0, stdout: '', stderr: '' };
    }
    if (argv[0] === 'rev-parse' && argv[1] === 'issue/1-task') {
      return {
        ok: true,
        status: 0,
        stdout: 'pre-bisect-tip-sha\n',
        stderr: '',
      };
    }
    return {
      ok: true,
      status: 0,
      stdout: 'mid-bisect-tested-sha\n',
      stderr: '',
    };
  };
  const pathExists = (p: string) => p === resolve('/repo/.git/BISECT_LOG');
  const readFile = (p: string) =>
    p === resolve('/repo/.git/BISECT_START') ? 'issue/1-task\n' : null;
  const result = detectInProgressOperation(
    resolve('/repo'),
    runGit,
    pathExists,
    readFile,
  );
  assert.deepEqual(result, { kind: 'bisect', tipSha: 'pre-bisect-tip-sha' });
});

test('detectInProgressOperation reports a bisect with a null tip when BISECT_START cannot be resolved', () => {
  const runGit = (argv: string[]): LocalGitCommandResult => {
    if (
      argv[0] === 'rev-parse' &&
      (argv.includes('MERGE_HEAD') || argv.includes('CHERRY_PICK_HEAD'))
    ) {
      return { ok: false, status: 1, stdout: '', stderr: '' };
    }
    if (argv[0] === 'rev-parse' && argv.includes('--git-path')) {
      if (argv.includes('BISECT_LOG')) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/.git/BISECT_LOG')}\n`,
          stderr: '',
        };
      }
      return { ok: false, status: 1, stdout: '', stderr: '' };
    }
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const pathExists = (p: string) => p === resolve('/repo/.git/BISECT_LOG');
  const result = detectInProgressOperation(
    resolve('/repo'),
    runGit,
    pathExists,
    () => null,
  );
  assert.deepEqual(result, { kind: 'bisect', tipSha: null });
});

// ---------------------------------------------------------------------------
// Orchestration unit tests (fully injected deps -- no real git, no gh)
// ---------------------------------------------------------------------------

function baseArgs(
  overrides: Partial<Parameters<typeof runLocalWorktreeRecovery>[0]> = {},
) {
  return {
    issue: 1,
    worktree: resolve('/repo/linked'),
    operatorConfirmedNoLiveSession: false,
    apply: false,
    agentId: 'test-agent',
    owner: '',
    repo: '',
    policy: '',
    now: '',
    preserveDir: '',
    help: false,
    ...overrides,
  };
}

/**
 * A clean repo's `git` fallback: reports no in-progress
 * merge/rebase/cherry-pick/bisect, and a generic `ok: true` empty result
 * for anything else. Tests that supply their own `runGit` override should
 * delegate to this for any argv they do not specifically handle, instead
 * of a bare `{ ok: true, ... }` literal, which would otherwise make
 * `detectInProgressOperation` spuriously report a `merge` in progress (a
 * real repo only ever resolves `MERGE_HEAD` etc. when that operation is
 * genuinely active).
 */
function cleanRepoRunGit(
  argv: string[],
  cwd = resolve('/repo/linked'),
): LocalGitCommandResult {
  if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
    return {
      ok: true,
      status: 0,
      stdout:
        cwd === resolve('/repo/primary')
          ? `${resolve('/repo/primary/.git')}\n`
          : `${resolve('/repo/primary/.git/worktrees/linked')}\n`,
      stderr: '',
    };
  }
  if (
    (argv[0] === 'rev-parse' &&
      argv.includes('-q') &&
      (argv.includes('MERGE_HEAD') || argv.includes('CHERRY_PICK_HEAD'))) ||
    (argv[0] === 'rev-parse' &&
      argv.includes('--git-path') &&
      argv.includes('BISECT_LOG'))
  ) {
    return { ok: false, status: 1, stdout: '', stderr: '' };
  }
  if (argv[0] === 'symbolic-ref' && argv.includes('--short')) {
    return { ok: true, status: 0, stdout: 'main\n', stderr: '' };
  }
  return { ok: true, status: 0, stdout: '', stderr: '' };
}

function fakeDeps(
  overrides: Partial<LocalWorktreeRecoveryDeps> = {},
  options: {
    retainRemovedWorktreePath?: boolean;
    retainRemovedWorktreeRecord?: boolean;
  } = {},
): LocalWorktreeRecoveryDeps {
  const okRouting = {
    state: 'local_worktree_occupied',
    reason: 'stale-claim-local-worktree-occupied',
    active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
    evidence: {
      local_worktree: {
        status: 'occupied',
        paths: [resolve('/repo/linked')],
        reason: null,
      },
    },
  };
  const deps: LocalWorktreeRecoveryDeps = {
    cwd: () => resolve('/repo/primary'),
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    confirmBlock: () => ({ ok: true, routing: okRouting, error: null }),
    checkLock: () => ({
      path: resolve('/repo/linked/.git/idd-claim.lock'),
      present: true,
      holder: {
        agentId: 'agent-x',
        claimId: 'claim-x',
        acquiredAt: '2026-09-24T00:00:00Z',
      },
    }),
    removeLockIfMatches: () => true,
    runGit: cleanRepoRunGit,
    pathExists: () => true,
    readDirectoryIdentity: (path) => ({
      dev: `dev:${path}`,
      ino: `ino:${path}`,
    }),
    realpathOrNull: (p: string) => p,
    readlinkOrNull: () => null,
    readPathFingerprint: () => 'test-fingerprint',
    acquireCloneLock: () => ({
      path: resolve('/repo/.idd-clone.lock'),
      token: 'tok',
    }),
    releaseCloneLock: () => {},
    resolveDevelopmentBranch: () => 'main',
    copyPath: () => {},
    removePath: () => {},
    ensurePreserveDir: () => resolve('/tmp/preserve'),
    now: () => '2026-09-25T00:00:00Z',
  };
  deps.removeWorktreeIfLockMatches = (
    worktreePath,
    repoPath,
    _expected,
    force,
  ) =>
    deps.runGit(
      ['worktree', 'remove', ...(force ? ['--force'] : []), worktreePath],
      repoPath,
    );
  Object.assign(deps, overrides);
  const removedWorktreePaths = new Set<string>();
  const originalRunGit = deps.runGit;
  deps.runGit = (argv, cwd) => {
    const result = originalRunGit(argv, cwd);
    if (argv[0] === 'worktree' && argv[1] === 'remove' && result.ok) {
      const removedPath = argv.at(-1);
      if (removedPath) {
        removedWorktreePaths.add(
          normalizeGitWorktreePathForComparison(removedPath),
        );
      }
    }
    return result;
  };
  const originalGuardedRemove = deps.removeWorktreeIfLockMatches;
  if (originalGuardedRemove) {
    deps.removeWorktreeIfLockMatches = (...args) => {
      const result = originalGuardedRemove(...args);
      if (result?.ok) {
        removedWorktreePaths.add(
          normalizeGitWorktreePathForComparison(args[0]),
        );
      }
      return result;
    };
  }
  const originalListWorktreeRecords = deps.listWorktreeRecords;
  deps.listWorktreeRecords = (cwd) => {
    const records = originalListWorktreeRecords(cwd);
    if (
      records === null ||
      options.retainRemovedWorktreeRecord ||
      removedWorktreePaths.size === 0
    ) {
      return records;
    }
    return records.filter(
      (record) =>
        !removedWorktreePaths.has(
          normalizeGitWorktreePathForComparison(record.path),
        ),
    );
  };
  const originalPathExists = deps.pathExists;
  deps.pathExists = (path) =>
    !options.retainRemovedWorktreePath &&
    removedWorktreePaths.has(normalizeGitWorktreePathForComparison(path))
      ? false
      : originalPathExists(path);
  const originalPathPresence = deps.pathPresence;
  deps.pathPresence = (path) =>
    !options.retainRemovedWorktreePath &&
    removedWorktreePaths.has(normalizeGitWorktreePathForComparison(path))
      ? 'absent'
      : (originalPathPresence?.(path) ??
        (deps.pathExists(path) ? 'present' : 'absent'));
  return deps;
}

test('never mutates without --operator-confirmed-no-live-session, regardless of --apply', () => {
  const deps = fakeDeps();
  let gitCalls = 0;
  deps.runGit = (argv) => {
    if (argv[0] === 'worktree' && argv[1] === 'remove') gitCalls += 1;
    if (argv[0] === 'stash' && argv[1] === 'push') gitCalls += 1;
    if (argv[0] === 'update-ref') gitCalls += 1;
    return cleanRepoRunGit(argv);
  };
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: false }),
    deps,
  );
  assert.equal(verdict.mutated, false);
  assert.equal(gitCalls, 0);
  assert.match(verdict.result, /operator-confirmed-no-live-session/);
});

test('--apply refuses before any mutation when neither POSIX flags nor a Windows helper apply (issue #5316)', () => {
  const deps = fakeDeps();
  deps.noFollowFlags = {};
  deps.windowsNoFollow = false;
  let mutatingCalls = 0;
  deps.runGit = (argv) => {
    if (argv[0] === 'worktree' && argv[1] === 'remove') mutatingCalls += 1;
    if (argv[0] === 'stash' && argv[1] === 'push') mutatingCalls += 1;
    if (argv[0] === 'update-ref') mutatingCalls += 1;
    return cleanRepoRunGit(argv);
  };
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.mutated, false);
  assert.equal(mutatingCalls, 0);
  assert.match(
    verdict.result,
    /does not support the no-follow and nonblocking file opens/,
  );
});

test('default (no --apply) never mutates, and reports the full plan', () => {
  const deps = fakeDeps();
  let mutatingCalls = 0;
  deps.runGit = (argv) => {
    if (
      (argv[0] === 'worktree' && argv[1] === 'remove') ||
      (argv[0] === 'stash' && argv[1] === 'push') ||
      argv[0] === 'update-ref'
    ) {
      mutatingCalls += 1;
    }
    if (argv[0] === 'status') {
      return { ok: true, status: 0, stdout: ' M tracked.txt\n', stderr: '' };
    }
    return cleanRepoRunGit(argv);
  };
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: false, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.mode, 'dry-run');
  assert.equal(verdict.mutated, false);
  assert.equal(mutatingCalls, 0);
  assert.equal(verdict.plan.stashes[0]?.hasChanges, true);
  assert.equal(verdict.plan.stashes[0]?.stashed, false);
  assert.ok(verdict.plan.removal?.wouldRun);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(
    verdict.plan.removal?.detail ?? '',
    /freshly verified unmerged fallback/,
  );
});

test('step 4 acquires the clone-scoped lock, re-checks, then removes, releasing even on failure', () => {
  const callOrder: string[] = [];
  const deps = fakeDeps({
    acquireCloneLock: () => {
      callOrder.push('acquire');
      return { path: resolve('/repo/.idd-clone.lock'), token: 'tok' };
    },
    releaseCloneLock: () => {
      callOrder.push('release');
    },
    confirmBlock: (() => {
      let call = 0;
      return () => {
        call += 1;
        callOrder.push(call === 1 ? 'confirm-step1' : 'confirm-recheck');
        return {
          ok: true,
          routing: {
            state: 'local_worktree_occupied',
            reason: 'stale-claim-local-worktree-occupied',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: 'occupied',
                paths: [resolve('/repo/linked')],
                reason: null,
              },
            },
          },
          error: null,
        };
      };
    })(),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        callOrder.push('remove');
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.mutated, true);
  assert.deepEqual(callOrder, [
    'confirm-step1',
    'acquire',
    'confirm-recheck',
    'confirm-recheck',
    'confirm-recheck',
    'confirm-recheck',
    'confirm-recheck',
    'confirm-recheck',
    'remove',
    'release',
  ]);
});

test('apply passes the gate and reaches the same mutation flow when the Windows helper stands in for the POSIX flags (issue #5316)', () => {
  const shim = windowsRecoveryCopyShim(() => ({ ok: true }));
  try {
    const callOrder: string[] = [];
    const deps = fakeDeps({
      noFollowFlags: {},
      windowsNoFollow: shim.deps,
      acquireCloneLock: () => {
        callOrder.push('acquire');
        return { path: resolve('/repo/.idd-clone.lock'), token: 'tok' };
      },
      releaseCloneLock: () => {
        callOrder.push('release');
      },
      confirmBlock: (() => {
        let call = 0;
        return () => {
          call += 1;
          callOrder.push(call === 1 ? 'confirm-step1' : 'confirm-recheck');
          return {
            ok: true,
            routing: {
              state: 'local_worktree_occupied',
              reason: 'stale-claim-local-worktree-occupied',
              active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
              evidence: {
                local_worktree: {
                  status: 'occupied',
                  paths: [resolve('/repo/linked')],
                  reason: null,
                },
              },
            },
            error: null,
          };
        };
      })(),
      runGit: (argv) => {
        if (argv[0] === 'worktree' && argv[1] === 'remove') {
          callOrder.push('remove');
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        return cleanRepoRunGit(argv);
      },
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
      deps,
    );
    assert.doesNotMatch(verdict.result, /does not support the no-follow/);
    assert.equal(verdict.mutated, true);
    assert.deepEqual(callOrder, [
      'confirm-step1',
      'acquire',
      'confirm-recheck',
      'confirm-recheck',
      'confirm-recheck',
      'confirm-recheck',
      'confirm-recheck',
      'confirm-recheck',
      'remove',
      'release',
    ]);
  } finally {
    shim.cleanup();
  }
});

test('linked cleanup stops when an ignored path is reclassified by stash', () => {
  let ignoredStatusCalls = 0;
  let stashListCalls = 0;
  let cleanCalled = false;
  let sourcePresent = true;
  const events: string[] = [];
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        ignoredStatusCalls += 1;
        return {
          ok: true,
          status: 0,
          // The modified ignore file initially hides this path. After the
          // stash restores the committed ignore rules, it is untracked and
          // therefore absent from the late ignored-only scan.
          stdout: ignoredStatusCalls === 1 ? '!! hidden.env\0' : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: ' M .gitignore\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        stashListCalls += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            stashListCalls === 1
              ? ''
              : 'stash@{0}: On issue/1-task: idd-lwr claim-x\n',
          stderr: '',
        };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        events.push('stash');
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'clean') {
        cleanCalled = true;
        sourcePresent = false;
        events.push('clean');
        assert.deepEqual(argv, ['clean', '-fdx', '--', ':(literal)hidden.env']);
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        events.push('remove');
        return cleanCalled
          ? { ok: true, status: 0, stdout: '', stderr: '' }
          : {
              ok: false,
              status: 1,
              stdout: '',
              stderr: 'contains modified or untracked files',
            };
      }
      return cleanRepoRunGit(argv);
    },
    copyPath: () => events.push('copy'),
    pathExists: (path) =>
      path === resolve('/repo/linked/hidden.env') ? sourcePresent : true,
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(events, ['copy', 'stash']);
  assert.equal(cleanCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /changed status before cleanup/);
});

test('step 4 stops when the target worktree is replaced while waiting for the clone lock', () => {
  let phase: 'before' | 'after' = 'before';
  let removeCalls = 0;
  const deps = fakeDeps({
    acquireCloneLock: () => {
      phase = 'after';
      return { path: resolve('/repo/.idd-clone.lock'), token: 'tok' };
    },
    readDirectoryIdentity: (path) => ({
      dev: 'dev',
      ino: `${phase}:${path}`,
    }),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalls += 1;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(removeCalls, 0);
  assert.match(
    verdict.result,
    /identity changed while waiting for the clone lock/,
  );
  assert.equal(verdict.plan.removal?.ran, false);
});

test('step 4 still releases the clone lock when removal fails', () => {
  const callOrder: string[] = [];
  const deps = fakeDeps({
    acquireCloneLock: () => {
      callOrder.push('acquire');
      return { path: resolve('/repo/.idd-clone.lock'), token: 'tok' };
    },
    releaseCloneLock: () => {
      callOrder.push('release');
    },
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        callOrder.push('remove-failed');
        return { ok: false, status: 1, stdout: '', stderr: 'boom' };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.mutated, false);
  assert.deepEqual(callOrder, ['acquire', 'remove-failed', 'release']);
});

test('step 4 verifies only the selected worktree after removal and never prunes the clone', () => {
  const callOrder: string[] = [];
  let removed = false;
  const deps = fakeDeps(
    {
      acquireCloneLock: () => {
        callOrder.push('acquire');
        return { path: resolve('/repo/.idd-clone.lock'), token: 'tok' };
      },
      releaseCloneLock: () => {
        callOrder.push('release');
      },
      runGit: (argv) => {
        if (argv[0] === 'worktree' && argv[1] === 'remove') {
          callOrder.push('remove');
          removed = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'worktree' && argv[1] === 'prune') {
          callOrder.push('unexpected-prune');
        }
        return cleanRepoRunGit(argv);
      },
      listWorktreeRecords: () => {
        if (removed) callOrder.push('verify-list');
        return removed
          ? [
              {
                path: resolve('/repo/primary'),
                branchRef: 'refs/heads/main',
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
              },
            ]
          : [
              {
                path: resolve('/repo/primary'),
                branchRef: 'refs/heads/main',
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
              },
              {
                path: resolve('/repo/linked'),
                branchRef: 'refs/heads/issue/1-task',
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
              },
            ];
      },
      pathPresence: (path) => {
        if (removed && path === resolve('/repo/linked')) {
          callOrder.push('verify-path');
          return 'absent';
        }
        return 'present';
      },
    },
    { retainRemovedWorktreePath: true },
  );
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.plan.removal?.ran, true);
  assert.deepEqual(callOrder, [
    'acquire',
    'remove',
    'verify-list',
    'verify-path',
    'release',
  ]);
});

test('step 4 records the observed target state and recovery action when verification fails', () => {
  const deps = fakeDeps(
    {
      runGit: (argv) =>
        argv[0] === 'worktree' && argv[1] === 'remove'
          ? { ok: true, status: 0, stdout: '', stderr: '' }
          : cleanRepoRunGit(argv),
      pathPresence: () => 'present',
    },
    {
      retainRemovedWorktreePath: true,
      retainRemovedWorktreeRecord: true,
    },
  );
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.ready, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(
    verdict.result,
    /post-removal verification failed: path=present/,
  );
  assert.ok(
    verdict.result.includes(
      `target-record=present(path=${resolve('/repo/linked')},`,
    ),
  );
  assert.match(verdict.result, /Next action: re-run local-worktree-recovery/);
  assert.match(verdict.result, /do not run git worktree prune/);
});

test('step 4 holds and reports both observations when post-removal probes fail', () => {
  let removed = false;
  const primaryRecord = {
    path: resolve('/repo/primary'),
    branchRef: 'refs/heads/main',
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
  };
  const linkedRecord = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
  };
  const deps = fakeDeps(
    {
      runGit: (argv) => {
        if (argv[0] === 'worktree' && argv[1] === 'remove') {
          removed = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        return cleanRepoRunGit(argv);
      },
      listWorktreeRecords: () =>
        removed ? null : [primaryRecord, linkedRecord],
      pathPresence: () => {
        if (removed) throw new Error('path probe failed');
        return 'present';
      },
    },
    { retainRemovedWorktreePath: true },
  );
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.ready, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /path=unknown \(path probe failed\)/);
  assert.match(verdict.result, /worktree-list=unavailable/);
  assert.match(verdict.result, /Next action: re-run local-worktree-recovery/);
});

test('step 4 returns a preservation verdict when clone-lock acquisition throws', () => {
  let stashListCalls = 0;
  const deps = fakeDeps({
    ensurePreserveDir: () => resolve('/tmp/preserve'),
    runGit: (argv) => {
      if (argv[0] === 'status' && argv.includes('--porcelain=v1')) {
        return { ok: true, status: 0, stdout: '!! .env\0', stderr: '' };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: ' M tracked.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        stashListCalls += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            stashListCalls === 1
              ? ''
              : 'stash@{0}: On issue/1-task: idd-lwr claim-x',
          stderr: '',
        };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv);
    },
    acquireCloneLock: () => {
      throw new Error('clone lock timeout');
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.preserveDir, null);
  assert.equal(verdict.plan.stashes.length, 0);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /clone-scoped lock: clone lock timeout/);
});

test('regression: a successful step-3 stash before a failed step-4 removal must not report success (CodeRabbit finding)', () => {
  // Reproduces the exact shape that made `verdict.mutated` alone unsafe for
  // the CLI's exit-code decision: step 3 stashes real changes (so `mutated`
  // becomes true) BEFORE step 4's `git worktree remove` fails. The caller
  // (`runCli`) must key off `verdict.plan.removal.ran`, not `mutated` --
  // this test pins the verdict shape that fix depends on.
  let stashListCalls = 0;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: ' M tracked.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        stashListCalls += 1;
        // First call is the pre-push baseline (empty); every call after the
        // stash push itself reports the tagged entry landed.
        return {
          ok: true,
          status: 0,
          stdout:
            stashListCalls === 1
              ? ''
              : 'stash@{0}: On issue/1-task: idd-lwr claim-x',
          stderr: '',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        return { ok: false, status: 1, stdout: '', stderr: 'boom' };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.stashed, true);
  assert.equal(verdict.mutated, true, 'step 3 did mutate (stashed changes)');
  assert.equal(
    verdict.plan.removal?.ran,
    false,
    'step 4 never actually removed the worktree',
  );
  // The exact formula runCli() uses under --apply: success iff removal ran.
  const success = verdict.plan.removal?.ran ?? false;
  assert.equal(success, false);
});

test('step 4 stops removal when the worktree-local lock no longer matches the recovered claim-id at recheck time', () => {
  // Step 1's own checkLock call must still see a MATCHING lock (so step 1
  // itself passes) -- only the step-4 recheck (the second call) sees a
  // different claim-id, simulating a takeover that happened in the window
  // between step 1 and step 4 acquiring the clone-scoped lock.
  let checkLockCalls = 0;
  const deps = fakeDeps({
    checkLock: () => {
      checkLockCalls += 1;
      if (checkLockCalls === 1) {
        return {
          path: resolve('/repo/linked/.git/idd-claim.lock'),
          present: true,
          holder: {
            agentId: 'agent-x',
            claimId: 'claim-x',
            acquiredAt: '2026-09-24T00:00:00Z',
          },
        };
      }
      return {
        path: resolve('/repo/linked/.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'someone-else',
          claimId: 'a-different-claim-id',
          acquiredAt: '2026-09-25T00:00:00Z',
        },
      };
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /no longer matches the recovered claim-id/);
});

test('step 1 refuses an active or stale claim whose local lock is absent', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    checkLock: () => ({
      path: resolve('/repo/linked/.git/idd-claim.lock'),
      present: false,
    }),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') removeCalled = true;
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'lock-mismatch');
  assert.equal(removeCalled, false);
});

test('step 1 refuses a lockless active legacy claim', () => {
  const deps = fakeDeps({
    checkLock: () => ({
      path: resolve('/repo/linked/.git/idd-claim.lock'),
      present: false,
    }),
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-occupied',
        active_claim: { claim_id: null, branch: 'issue/1-task' },
        evidence: {
          local_worktree: {
            status: 'occupied',
            paths: [resolve('/repo/linked')],
            reason: null,
          },
        },
      },
      error: null,
    }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'lock-mismatch');
  assert.match(verdict.result, /active legacy claim/);
});

test('step 4 proceeds when the worktree-local lock is absent at recheck time (legacy release)', () => {
  const deps = fakeDeps({
    checkLock: () => ({ path: resolve('/x'), present: false }),
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'released-claim-local-worktree-occupied',
        active_claim: null,
        evidence: {
          released_claim: { claim_id: null, branch: 'issue/1-task' },
          local_worktree: {
            status: 'occupied',
            paths: [resolve('/repo/linked')],
            reason: null,
          },
        },
      },
      error: null,
    }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.removal?.ran, true);
});

test('step 1 always calls confirmBlock, even for a prunable-and-absent record (never skips the network check)', () => {
  let confirmCalls = 0;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
    ],
    pathExists: (p) => p !== resolve('/repo/linked'),
    confirmBlock: () => {
      confirmCalls += 1;
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: 'stale-claim-local-worktree-occupied',
          active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
          evidence: {
            local_worktree: {
              status: 'unreadable',
              paths: [resolve('/repo/linked')],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
  });
  const verdict = runLocalWorktreeRecovery(baseArgs({ apply: false }), deps);
  assert.equal(confirmCalls, 1);
  assert.equal(verdict.step1.outcome, 'blocked-prunable');
  assert.equal(verdict.plan.prunableShortcut, true);
});

test('prunable shortcut accepts the explicit absent probe from routing', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
    ],
    pathExists: (path) => path !== resolve('/repo/linked'),
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'stale',
        reason: 'active-claim-stale',
        active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
        evidence: {
          local_worktree: { status: 'absent', paths: [], reason: null },
        },
      },
      error: null,
    }),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'blocked-prunable');
  assert.equal(verdict.plan.removal?.ran, true);
  assert.equal(removeCalled, true);
});

test('prunable shortcut accepts the legacy-released routing shape', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
    ],
    pathExists: (path) => path !== resolve('/repo/linked'),
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'unclaimed',
        reason: 'legacy-released',
        active_claim: null,
        evidence: {
          released_claim: { claim_id: null, branch: 'issue/1-task' },
          local_worktree: { status: 'absent', paths: [], reason: null },
        },
      },
      error: null,
    }),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'blocked-prunable');
  assert.equal(verdict.plan.removal?.ran, true);
  assert.equal(removeCalled, true);
});

test('prunable shortcut refuses a fresh non-stale absent routing result', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
    ],
    pathExists: (path) => path !== resolve('/repo/linked'),
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'non_inheritable',
        reason: 'active-claim-non-stale',
        active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
        evidence: {
          local_worktree: { status: 'absent', paths: [], reason: null },
        },
      },
      error: null,
    }),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'not-blocked');
  assert.equal(removeCalled, false);
  assert.match(verdict.result, /state=non_inheritable/);
});

test('step 4 re-verifies the prunable shortcut fresh under the clone lock, not just step 1s stale read (CodeRabbit finding)', () => {
  // The window between step 1's read and the clone-scoped lock acquisition
  // is exactly what the lock exists to close -- the shortcut path must be
  // re-checked fresh too, not exempted from the re-check the ordinary path
  // gets.
  let listCalls = 0;
  const prunableRecord = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const primaryRecord = {
    path: resolve('/repo/primary'),
    branchRef: 'refs/heads/main',
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
  };
  let removeCalled = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => {
      listCalls += 1;
      // First call (step 1) sees the prunable-and-absent record; the
      // second call (step 4's fresh re-check, while the clone lock is
      // held) finds it now LOCKED -- simulating another session having
      // touched it in the window between step 1 and the lock acquisition.
      return listCalls === 1
        ? [primaryRecord, prunableRecord]
        : [primaryRecord, { ...prunableRecord, locked: true }];
    },
    pathExists: (p) => p !== resolve('/repo/linked'),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'blocked-prunable');
  assert.equal(removeCalled, false, 'must never remove on a stale shortcut');
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /no longer matches at recheck time/);
});

test('prunable shortcut rechecks takeover eligibility before removal', () => {
  let confirmCalls = 0;
  let removeCalled = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
    ],
    pathExists: (path) => path !== resolve('/repo/linked'),
    confirmBlock: () => {
      confirmCalls += 1;
      const stale = confirmCalls === 1;
      return {
        ok: true,
        routing: {
          state: stale ? 'stale' : 'non_inheritable',
          reason: stale ? 'active-claim-stale' : 'active-claim-non-stale',
          active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
          evidence: {
            local_worktree: { status: 'absent', paths: [], reason: null },
          },
        },
        error: null,
      };
    },
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(confirmCalls, 2);
  assert.equal(verdict.step1.outcome, 'blocked-prunable');
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /no longer matches at recheck time/);
});

test('prunable shortcut removes the worktree with `--force`', () => {
  const removeArgv: string[][] = [];
  const record = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      record,
    ],
    pathExists: () => false,
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeArgv.push(argv);
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(removeArgv, [
    ['worktree', 'remove', '--force', resolve('/repo/linked')],
  ]);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('prunable shortcut preserves the vanished worktree private admin directory', () => {
  const copied: string[] = [];
  let removed = false;
  const deps = fakeDeps({
    pathExists: (path) => path !== resolve('/repo/linked'),
    findWorktreeAdminDir: () => ({
      path: resolve('/repo/primary/.git/worktrees/linked'),
      error: null,
    }),
    copyPath: (_from, to) => copied.push(to),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') removed = true;
      return cleanRepoRunGit(argv);
    },
  });
  deps.listWorktreeRecords = () =>
    removed
      ? [
          {
            path: resolve('/repo/primary'),
            branchRef: 'refs/heads/main',
            detached: false,
            bare: false,
            locked: false,
            prunable: false,
          },
        ]
      : [
          {
            path: resolve('/repo/primary'),
            branchRef: 'refs/heads/main',
            detached: false,
            bare: false,
            locked: false,
            prunable: false,
          },
          {
            path: resolve('/repo/linked'),
            branchRef: 'refs/heads/issue/1-task',
            detached: false,
            bare: false,
            locked: false,
            prunable: true,
          },
        ];
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(copied, [resolve('/tmp/preserve/prunable-gitdir')]);
  assert.equal(verdict.plan.prunableAdminCopy?.copiedTo, copied[0]);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('prunable shortcut validates explicit preserve-dir before creating it inside the vanished admin directory (Copilot review finding)', () => {
  const adminPath = resolve('/repo/primary/.git/worktrees/linked');
  const unsafePreserveDir = `${adminPath}/preserve`;
  let ensurePreserveDirCalls = 0;
  let copyCalled = false;
  const deps = fakeDeps({
    pathExists: (path) => path !== resolve('/repo/linked'),
    realpathOrNull: (path) => path,
    findWorktreeAdminDir: () => ({ path: adminPath, error: null }),
    runGit: (argv, cwd) => {
      if (
        argv[0] === 'rev-parse' &&
        argv.includes('--absolute-git-dir') &&
        cwd === resolve('/repo/linked')
      ) {
        return { ok: false, status: 1, stdout: '', stderr: 'vanished' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    ensurePreserveDir: () => {
      ensurePreserveDirCalls += 1;
      return unsafePreserveDir;
    },
    copyPath: () => {
      copyCalled = true;
    },
  });
  deps.listWorktreeRecords = () => [
    {
      path: resolve('/repo/primary'),
      branchRef: 'refs/heads/main',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
    {
      path: resolve('/repo/linked'),
      branchRef: 'refs/heads/issue/1-task',
      detached: false,
      bare: false,
      locked: false,
      prunable: true,
    },
  ];
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      preserveDir: unsafePreserveDir,
    }),
    deps,
  );
  assert.equal(ensurePreserveDirCalls, 0);
  assert.equal(copyCalled, false);
  assert.equal(verdict.mutated, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /admin-data backup destination is inside/);
});

test('retains a partial prunable admin copy and blocks removal', () => {
  const deps = fakeDeps({
    pathExists: (path) => path !== resolve('/repo/linked'),
    findWorktreeAdminDir: () => ({
      path: resolve('/repo/primary/.git/worktrees/linked'),
      error: null,
    }),
    copyPath: () => {
      throw new Error('copy interrupted');
    },
  });
  deps.listWorktreeRecords = () => [
    {
      path: resolve('/repo/primary'),
      branchRef: 'refs/heads/main',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
    {
      path: resolve('/repo/linked'),
      branchRef: 'refs/heads/issue/1-task',
      detached: false,
      bare: false,
      locked: false,
      prunable: true,
    },
  ];
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(verdict.plan.prunableAdminCopy, {
    source: resolve('/repo/primary/.git/worktrees/linked'),
    copiedTo: resolve('/tmp/preserve/prunable-gitdir'),
    destinationFingerprint: null,
    copyFailed: true,
    plannedTo: resolve('/tmp/preserve/prunable-gitdir'),
  });
  assert.equal(verdict.preserveDir, resolve('/tmp/preserve'));
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /could not copy the prunable/);
});

test('prunable shortcut rechecks claim identity after copying private admin data', () => {
  let confirmCalls = 0;
  let removeCalled = false;
  const deps = fakeDeps({
    confirmBlock: () => {
      confirmCalls += 1;
      const claimId = confirmCalls >= 4 ? 'claim-y' : 'claim-x';
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: 'stale-claim-local-worktree-occupied',
          active_claim: { claim_id: claimId, branch: 'issue/1-task' },
          evidence: {
            local_worktree: {
              status: 'unreadable',
              paths: [resolve('/repo/linked')],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
    pathExists: (path) => path !== resolve('/repo/linked'),
    findWorktreeAdminDir: () => ({
      path: resolve('/repo/primary/.git/worktrees/linked'),
      error: null,
    }),
    copyPath: () => {},
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  deps.listWorktreeRecords = () => [
    {
      path: resolve('/repo/primary'),
      branchRef: 'refs/heads/main',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
    {
      path: resolve('/repo/linked'),
      branchRef: 'refs/heads/issue/1-task',
      detached: false,
      bare: false,
      locked: false,
      prunable: true,
    },
  ];
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(confirmCalls, 4);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /final prunable-worktree routing/);
});

test('prunable shortcut rechecks legacy release status before removal', () => {
  let confirmCalls = 0;
  let removeCalled = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
    ],
    pathExists: (path) => path !== resolve('/repo/linked'),
    confirmBlock: () => {
      confirmCalls += 1;
      const released = confirmCalls < 5;
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: released
            ? 'released-claim-local-worktree-occupied'
            : 'stale-claim-local-worktree-occupied',
          active_claim: released
            ? null
            : { claim_id: null, branch: 'issue/1-task' },
          evidence: {
            released_claim: {
              claim_id: null,
              branch: 'issue/1-task',
            },
            local_worktree: {
              status: 'unreadable',
              paths: [resolve('/repo/linked')],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
    findWorktreeAdminDir: () => ({
      path: resolve('/repo/primary/.git/worktrees/linked'),
      error: null,
    }),
    copyPath: () => {},
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(confirmCalls, 5);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /final prunable-worktree routing/);
});

test('prunable shortcut re-verifies the admin backup immediately before removal', () => {
  let confirmCalls = 0;
  let backupExists = false;
  let removeCalled = false;
  const record = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      record,
    ],
    pathExists: (path) => {
      if (path === resolve('/repo/linked')) return false;
      if (path === resolve('/tmp/preserve/prunable-gitdir'))
        return backupExists;
      return true;
    },
    confirmBlock: () => {
      confirmCalls += 1;
      if (confirmCalls >= 4) backupExists = false;
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: 'stale-claim-local-worktree-occupied',
          active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
          evidence: {
            local_worktree: {
              status: 'unreadable',
              paths: [resolve('/repo/linked')],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
    findWorktreeAdminDir: () => ({
      path: resolve('/repo/primary/.git/worktrees/linked'),
      error: null,
    }),
    copyPath: () => {
      backupExists = true;
    },
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(confirmCalls, 4);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /admin-data backup disappeared or moved/);
});

test('prunable shortcut rechecks claim identity after final backup verification', () => {
  let confirmCalls = 0;
  let removeCalled = false;
  const record = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      record,
    ],
    pathExists: (path) => path !== resolve('/repo/linked'),
    confirmBlock: () => {
      confirmCalls += 1;
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: 'stale-claim-local-worktree-occupied',
          active_claim: {
            claim_id: confirmCalls >= 5 ? 'claim-y' : 'claim-x',
            branch: 'issue/1-task',
          },
          evidence: {
            local_worktree: {
              status: 'unreadable',
              paths: [resolve('/repo/linked')],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
    findWorktreeAdminDir: () => ({
      path: resolve('/repo/primary/.git/worktrees/linked'),
      error: null,
    }),
    copyPath: () => {},
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(confirmCalls, 5);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /final prunable-worktree routing/);
});

test('prunable shortcut stops when the target is recreated after the final record check', () => {
  let targetPathChecks = 0;
  let removeCalled = false;
  const record = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      record,
    ],
    pathExists: (path) => {
      if (path !== resolve('/repo/linked')) return false;
      targetPathChecks += 1;
      // The second final shortcut predicate observes a checkout recreated
      // after the first final record check. It must fail closed instead of
      // accepting ordinary occupied routing and force-removing it.
      return targetPathChecks >= 5;
    },
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-occupied',
        active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
        evidence: {
          local_worktree: {
            status: 'unreadable',
            paths: [resolve('/repo/linked')],
            reason: 'recreated checkout is unreadable',
          },
        },
      },
      error: null,
    }),
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /final prunable-worktree routing/);
});

test('prunable shortcut stops when private admin-directory ownership cannot be established', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
    ],
    pathExists: (path) => path !== resolve('/repo/linked'),
    findWorktreeAdminDir: () => ({
      path: null,
      error: 'no readable gitdir pointer matched the target',
    }),
    runGit: (argv, cwd) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv, cwd);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );

  assert.equal(removeCalled, false);
  assert.equal(verdict.ready, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /could not locate the prunable worktree/);
});

test('dry-run planning failures clear the ready gate', () => {
  const deps = fakeDeps({
    pathExists: (path) =>
      path !== resolve('/repo/linked') && path !== resolve('/tmp/explicit'),
    findWorktreeAdminDir: () => ({
      path: null,
      error: 'no readable gitdir pointer matched the target',
    }),
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      {
        path: resolve('/repo/linked'),
        branchRef: 'refs/heads/issue/1-task',
        detached: false,
        bare: false,
        locked: false,
        prunable: true,
      },
    ],
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: false, preserveDir: resolve('/tmp/explicit') }),
    deps,
  );
  assert.equal(verdict.ready, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /could not plan the prunable/);
});

test('dry-run preservation probe failures clear the ready gate', () => {
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: false, status: 128, stdout: '', stderr: 'status failed' };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: false, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.ready, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(
    verdict.result,
    /dry-run preservation probes were incomplete or failed/,
  );
});

test('dry-run rejects an existing explicit preserve directory', () => {
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: false, preserveDir: resolve('/tmp/preserve') }),
    fakeDeps(),
  );
  assert.equal(verdict.step1.outcome, 'preserve-dir-exists');
  assert.equal(verdict.ready, false);
  assert.equal(verdict.mutated, false);
  assert.match(verdict.result, /must name a new directory/);
});

test('apply reserves an explicit preserve directory before any Git mutation', () => {
  const mutatingCalls: string[][] = [];
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      preserveDir: resolve('/tmp/preserve'),
      operatorConfirmedNoLiveSession: true,
    }),
    fakeDeps({
      ensurePreserveDir: () => {
        throw new Error('EEXIST: destination already exists');
      },
      runGit: (argv) => {
        if (
          (argv[0] === 'stash' && argv[1] === 'push') ||
          argv[0] === 'update-ref'
        ) {
          mutatingCalls.push(argv);
        }
        return cleanRepoRunGit(argv);
      },
    }),
  );
  assert.deepEqual(mutatingCalls, []);
  assert.equal(verdict.ready, false);
  assert.equal(verdict.mutated, false);
  assert.match(verdict.result, /reserve --preserve-dir before preservation/);
});

test('dry-run plans a prunable worktree private admin-directory backup without creating it', () => {
  let ensureCalls = 0;
  const deps = fakeDeps({
    pathExists: (path) =>
      path !== resolve('/repo/linked') && path !== resolve('/tmp/explicit'),
    findWorktreeAdminDir: () => ({
      path: resolve('/repo/primary/.git/worktrees/linked'),
      error: null,
    }),
    ensurePreserveDir: () => {
      ensureCalls += 1;
      return resolve('/tmp/explicit');
    },
  });
  deps.listWorktreeRecords = () => [
    {
      path: resolve('/repo/primary'),
      branchRef: 'refs/heads/main',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
    {
      path: resolve('/repo/linked'),
      branchRef: 'refs/heads/issue/1-task',
      detached: false,
      bare: false,
      locked: false,
      prunable: true,
    },
  ];
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: false, preserveDir: resolve('/tmp/explicit') }),
    deps,
  );
  assert.equal(ensureCalls, 0);
  assert.equal(verdict.preserveDir, resolve('/tmp/explicit'));
  assert.deepEqual(verdict.plan.prunableAdminCopy, {
    source: resolve('/repo/primary/.git/worktrees/linked'),
    copiedTo: null,
    destinationFingerprint: null,
    copyFailed: false,
    plannedTo: resolve('/tmp/explicit/prunable-gitdir'),
  });
  assert.equal(verdict.plan.removal?.ran, false);
});

test('dry-run rejects an existing explicit preserve directory for a prunable shortcut', () => {
  const deps = fakeDeps({
    pathExists: (path) => path !== resolve('/repo/linked'),
    findWorktreeAdminDir: () => ({
      path: resolve('/repo/primary/.git/worktrees/linked'),
      error: null,
    }),
  });
  deps.listWorktreeRecords = () => [
    {
      path: resolve('/repo/primary'),
      branchRef: 'refs/heads/main',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
    {
      path: resolve('/repo/linked'),
      branchRef: 'refs/heads/issue/1-task',
      detached: false,
      bare: false,
      locked: false,
      prunable: true,
    },
  ];
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: false, preserveDir: resolve('/tmp/explicit') }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'preserve-dir-exists');
  assert.equal(verdict.ready, false);
  assert.equal(verdict.mutated, false);
  assert.match(verdict.result, /must name a new directory/);
});

test('prunable shortcut stops when the record becomes locked immediately before force removal', () => {
  let listCalls = 0;
  let removeCalled = false;
  const record = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const deps = fakeDeps({
    listWorktreeRecords: () => {
      listCalls += 1;
      return [
        {
          path: resolve('/repo/primary'),
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
        listCalls >= 3 ? { ...record, locked: true } : record,
      ];
    },
    pathExists: () => false,
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(listCalls, 3);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /before forced removal/);
});

test('forced retry uses the identity-bound removal guard', () => {
  let forcedRunCalled = false;
  let guardCalls = 0;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (
        argv[0] === 'worktree' &&
        argv[1] === 'remove' &&
        argv[2] === '--force'
      ) {
        forcedRunCalled = true;
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        return {
          ok: false,
          status: 1,
          stdout: '',
          stderr: 'submodules cannot be moved or removed',
        };
      }
      return cleanRepoRunGit(argv);
    },
    removeWorktreeIfLockMatches: (_path, _repo, _expected, force) => {
      guardCalls += 1;
      return force
        ? null
        : {
            ok: false,
            status: 1,
            stdout: '',
            stderr: 'submodules cannot be moved or removed',
          };
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(guardCalls, 2);
  assert.equal(forcedRunCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /identity-bound forced removal/);
});

test('forced retry re-verifies preservation after the final identity checks', () => {
  let firstRemovalAttempt = false;
  let statusCalls = 0;
  let guardCalls = 0;
  let stashListCalls = 0;
  const tag = 'idd-lwr claim-x';
  const stashEntry = `stash@{0}: On issue/1-task: ${tag}`;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv.includes('--porcelain=v1')) {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'status') {
        statusCalls += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            !firstRemovalAttempt && statusCalls === 1 ? ' M tracked.txt\n' : '',
          stderr: '',
        };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        stashListCalls += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            stashListCalls === 1 || stashListCalls === 17
              ? ''
              : `${stashEntry}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
    removeWorktreeIfLockMatches: (_path, _repo, _expected, force) => {
      guardCalls += 1;
      if (!force) {
        firstRemovalAttempt = true;
        return {
          ok: false,
          status: 1,
          stdout: '',
          stderr: 'submodules cannot be moved or removed',
        };
      }
      return { ok: true, status: 0, stdout: '', stderr: '' };
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(stashListCalls, 17);
  assert.equal(guardCalls, 1);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(
    verdict.result,
    /final preservation artifact disappeared after final forced-removal identity checks/,
  );
});

test('forced retry accepts sequential stashes with the same recovery tag', () => {
  let firstRemovalAttempt = false;
  let stashPushCount = 0;
  let guardCalls = 0;
  const tag = 'idd-lwr claim-x';
  const first = `stash@{0}: On issue/1-task: ${tag}`;
  const both = `${first}\nstash@{1}: On issue/1-task: ${tag}`;
  const all = `${both}\nstash@{2}: On issue/1-task: ${tag}`;
  const allFour = `${all}\nstash@{3}: On issue/1-task: ${tag}`;
  const allFive = `${allFour}\nstash@{4}: On issue/1-task: ${tag}`;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv.includes('--porcelain=v1')) {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: firstRemovalAttempt ? ' M late.txt\n' : ' M tracked.txt\n',
          stderr: '',
        };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        stashPushCount += 1;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        return {
          ok: true,
          status: 0,
          stdout:
            stashPushCount >= 5
              ? `${allFive}\n`
              : stashPushCount >= 4
                ? `${allFour}\n`
                : stashPushCount >= 3
                  ? `${all}\n`
                  : stashPushCount >= 2
                    ? `${both}\n`
                    : stashPushCount === 1
                      ? `${first}\n`
                      : '',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
    removeWorktreeIfLockMatches: (_path, _repo, _expected, force) => {
      guardCalls += 1;
      if (!force) {
        firstRemovalAttempt = true;
        return {
          ok: false,
          status: 1,
          stdout: '',
          stderr: 'submodules cannot be moved or removed',
        };
      }
      return { ok: true, status: 0, stdout: '', stderr: '' };
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(stashPushCount, 5);
  assert.equal(guardCalls, 2);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('generic removal failures do not authorize forced retry after an unmerged fallback', () => {
  let guardCalls = 0;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: 'UU conflict.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return {
          ok: false,
          status: 1,
          stdout: 'conflict.txt: needs merge\n',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
    removeWorktreeIfLockMatches: (_path, _repo, _expected, force) => {
      guardCalls += 1;
      return force
        ? { ok: true, status: 0, stdout: '', stderr: '' }
        : {
            ok: false,
            status: 1,
            stdout: '',
            stderr: 'fatal: cannot remove dirty worktree',
          };
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(guardCalls, 1);
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackAllPreserved, true);
  assert.equal(verdict.plan.removal?.ran, false);
});

test('verified unmerged fallback authorizes a narrow forced retry for dirty removal', () => {
  let guardCalls = 0;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: 'UU conflict.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return {
          ok: false,
          status: 1,
          stdout: 'conflict.txt: needs merge\n',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
    removeWorktreeIfLockMatches: (_path, _repo, _expected, force) => {
      guardCalls += 1;
      return force
        ? { ok: true, status: 0, stdout: '', stderr: '' }
        : {
            ok: false,
            status: 1,
            stdout: '',
            stderr: `fatal: ${resolve('/repo/linked')} contains modified or untracked files, use --force to delete it`,
          };
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(guardCalls, 2);
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackAllPreserved, true);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('legacy lockless claims may complete the forced retry through the guard', () => {
  let guardCalls = 0;
  const deps = fakeDeps({
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'released-claim-local-worktree-occupied',
        active_claim: null,
        evidence: {
          local_worktree: {
            status: 'occupied',
            paths: [resolve('/repo/linked')],
            reason: null,
          },
          released_claim: { claim_id: null, branch: 'issue/1-task' },
        },
      },
      error: null,
    }),
    checkLock: () => ({
      path: resolve('/repo/linked/.git/idd-claim.lock'),
      present: false,
    }),
    removeWorktreeIfLockMatches: (_path, _repo, _expected, force) => {
      guardCalls += 1;
      return force
        ? {
            ok: true,
            status: 0,
            stdout: '',
            stderr: '',
          }
        : {
            ok: false,
            status: 1,
            stdout: '',
            stderr: 'submodules cannot be moved or removed',
          };
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(guardCalls, 2);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('verified prunable shortcuts may keep unreadable routing during final checks', () => {
  let removeCalled = false;
  let confirmCalls = 0;
  const record = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      record,
    ],
    pathExists: (p) => p !== resolve('/repo/linked'),
    confirmBlock: () => {
      confirmCalls += 1;
      const finalCheck = confirmCalls >= 2;
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied' as const,
          reason: finalCheck
            ? 'stale-claim-local-worktree-unreadable'
            : 'stale-claim-local-worktree-occupied',
          active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
          evidence: {
            local_worktree: {
              status: finalCheck
                ? ('unreadable' as const)
                : ('occupied' as const),
              paths: [resolve('/repo/linked')],
              reason: finalCheck ? 'prunable path is absent' : null,
            },
          },
        },
        error: null,
      };
    },
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(removeCalled, true);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('dry-run never creates the preserve directory for an uninitialized submodule', () => {
  let ensureCalls = 0;
  const deps = fakeDeps({
    ensurePreserveDir: () => {
      ensureCalls += 1;
      return resolve('/tmp/preserve');
    },
    runGit: (argv) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return { ok: true, status: 0, stdout: '-abc123 sub\n', stderr: '' };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: false, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(ensureCalls, 0, 'dry-run must have zero side effects');
  assert.equal(verdict.plan.uninitializedSubmodules[0]?.copiedTo, null);
});

test('unknown uninitialized-submodule paths block removal before preservation is trusted', () => {
  let removeCalled = false;
  const copied: string[] = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? '-0000000000000000000000000000000000000000 uninitialized\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv, cwd);
    },
    pathPresence: (path) =>
      path === resolve('/repo/linked/uninitialized') ? 'unknown' : 'present',
    copyPath: (_from, to) => copied.push(to),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.uninitializedSubmodules[0]?.copiedTo, null);
  assert.equal(
    copied.some((path) => path.includes('uninitialized-')),
    false,
  );
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal, null);
  assert.match(verdict.result, /stopping before removal/);
});

test('retains a partial uninitialized-submodule copy and blocks removal', () => {
  const copied: string[] = [];
  let removeCalled = false;
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: cwd === resolve('/repo/linked') ? '-abc123 submodule\n' : '',
          stderr: '',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv, cwd);
    },
    pathPresence: () => 'present',
    copyPath: (_from, to) => {
      copied.push(to);
      throw new Error('unsupported special file in recovery source');
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  const entry = verdict.plan.uninitializedSubmodules[0];
  assert.equal(entry?.copiedTo, copied[0]);
  assert.equal(entry?.copyFailed, true);
  assert.equal(verdict.mutated, true);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal, null);
  assert.match(verdict.result, /could not be fully verified/);
});

test('excludes uninitialized submodule contents from the parent stash', () => {
  const stashCalls: string[][] = [];
  let stashPushCount = 0;
  const sha = '0'.repeat(40);
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked') ? `-${sha} uninitialized*\n` : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? ' M tracked.txt\n?? uninitialized*\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        return {
          ok: true,
          status: 0,
          stdout:
            Array.from(
              { length: stashPushCount },
              (_, index) =>
                `stash@{${index}}: On issue/1-task: idd-lwr claim-x`,
            ).join('\n') + (stashPushCount > 0 ? '\n' : ''),
          stderr: '',
        };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        stashPushCount += 1;
        stashCalls.push(argv);
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(stashCalls, [
    [
      'stash',
      'push',
      '--include-untracked',
      '-m',
      'idd-lwr claim-x',
      '--',
      '.',
      ':(exclude,literal)uninitialized*',
    ],
    [
      'stash',
      'push',
      '--include-untracked',
      '-m',
      'idd-lwr claim-x',
      '--',
      '.',
      ':(exclude,literal)uninitialized*',
    ],
  ]);
  assert.equal(
    verdict.plan.uninitializedSubmodules[0]?.copiedTo !== null,
    true,
  );
  assert.equal(verdict.plan.removal?.ran, true);
});

test('refuses the cwd-inside-target invariant before step 1 ever runs', () => {
  let confirmCalls = 0;
  const deps = fakeDeps({
    cwd: () => resolve('/repo/linked/nested'),
    confirmBlock: () => {
      confirmCalls += 1;
      return { ok: true, routing: null, error: null };
    },
  });
  const verdict = runLocalWorktreeRecovery(baseArgs({ apply: false }), deps);
  assert.equal(verdict.step1.outcome, 'cwd-inside-target');
  assert.equal(confirmCalls, 0);
});

test('refuses invocation from a linked worktree even when targeting the primary', () => {
  let confirmCalls = 0;
  const deps = fakeDeps({
    cwd: () => resolve('/repo/linked'),
    confirmBlock: () => {
      confirmCalls += 1;
      return { ok: true, routing: null, error: null };
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ worktree: resolve('/repo/primary') }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'cwd-outside-primary');
  assert.equal(confirmCalls, 0);
});

test('refuses a present linked worktree when its private gitdir cannot be resolved', () => {
  let confirmCalls = 0;
  const deps = fakeDeps({
    confirmBlock: () => {
      confirmCalls += 1;
      return { ok: true, routing: null, error: null };
    },
    runGit: (argv) => {
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        return { ok: false, status: 1, stdout: '', stderr: 'probe failed' };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(baseArgs(), deps);
  assert.equal(verdict.step1.outcome, 'target-gitdir-unresolved');
  assert.equal(confirmCalls, 0);
});

test('refuses --preserve-dir inside the target worktree before any mutation (Copilot review finding)', () => {
  const deps = fakeDeps({
    realpathOrNull: (p) => p,
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      preserveDir: resolve('/repo/linked/backup'),
    }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'preserve-dir-inside-target');
  assert.equal(verdict.mutated, false);
});

test('refuses a dangling preserve-dir symlink into the target worktree', () => {
  const deps = fakeDeps({
    realpathOrNull: (p) => (p === resolve('/repo/linked') ? p : null),
    readlinkOrNull: (p) =>
      p === resolve('/tmp/preserve-link')
        ? resolve('/repo/linked/not-created')
        : null,
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      preserveDir: resolve('/tmp/preserve-link'),
    }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'preserve-dir-inside-target');
  assert.equal(verdict.mutated, false);
});

test('refuses a preserve directory inside the linked worktree private gitdir', () => {
  const deps = fakeDeps({
    realpathOrNull: (p) => p,
    runGit: (argv) => {
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/primary/.git/worktrees/linked')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      preserveDir: resolve('/repo/primary/.git/worktrees/linked/preserve'),
    }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'preserve-dir-inside-target-gitdir');
  assert.equal(verdict.mutated, false);
});

test('refuses an ignored-file destination whose child symlink points into the target', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    realpathOrNull: (p) => (p === resolve('/repo/linked') ? p : null),
    readlinkOrNull: (p) =>
      p === resolve('/tmp/preserve/ignored')
        ? resolve('/repo/linked/.redirect')
        : null,
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        return {
          ok: true,
          status: 0,
          stdout: '!! secret.env\0',
          stderr: '',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      preserveDir: resolve('/tmp/preserve'),
    }),
    deps,
  );
  assert.equal(verdict.plan.ignoredFilesScanFailed, true);
  assert.equal(removeCalled, false);
  assert.equal(verdict.mutated, false);
});

test('refuses an ignored-file destination whose child symlink points into the linked private gitdir', () => {
  let removeCalled = false;
  const privateGitDir = resolve('/repo/primary/.git/worktrees/linked');
  const deps = fakeDeps({
    realpathOrNull: (p) =>
      p === resolve('/repo/linked') || p === privateGitDir ? p : null,
    readlinkOrNull: (p) =>
      p === resolve('/tmp/preserve/ignored')
        ? `${privateGitDir}/redirect`
        : null,
    runGit: (argv, cwd) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        return {
          ok: true,
          status: 0,
          stdout: '!! secret.env\0',
          stderr: '',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv, cwd);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      preserveDir: resolve('/tmp/preserve'),
    }),
    deps,
  );
  assert.equal(verdict.plan.ignoredFilesScanFailed, true);
  assert.equal(removeCalled, false);
  assert.equal(verdict.mutated, false);
});

test('uses collision-safe destinations for uninitialized submodule paths', () => {
  const copiedTo: string[] = [];
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        const sha = '0'.repeat(40);
        return {
          ok: true,
          status: 0,
          stdout: `-${sha} a/b\n-${sha} a_b\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
    pathExists: (path) =>
      !path.includes(join('/.git/worktrees/linked/modules/')),
    copyPath: (_from, to) => copiedTo.push(to),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.removal?.ran, true);
  assert.equal(copiedTo.length, 6);
  assert.equal(new Set(copiedTo).size, 2);
});

test('refuses a fresh routing state of `-local-worktree-unreadable` outside the prunable shortcut (Copilot review finding)', () => {
  const deps = fakeDeps({
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-unreadable',
        active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
        evidence: {
          local_worktree: {
            status: 'unreadable',
            paths: [resolve('/repo/linked')],
            reason: 'some read failure',
          },
        },
      },
      error: null,
    }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'blocked-unreadable');
  assert.equal(verdict.mutated, false);
});

test('independently verified prunable worktrees may be unreadable at recheck', () => {
  let confirmCalls = 0;
  let removeCalled = false;
  const record = {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  };
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
      record,
    ],
    pathExists: (path) => path !== resolve('/repo/linked'),
    confirmBlock: () => {
      confirmCalls += 1;
      const unreadable = confirmCalls >= 2;
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied' as const,
          reason: unreadable
            ? 'stale-claim-local-worktree-unreadable'
            : 'stale-claim-local-worktree-occupied',
          active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
          evidence: {
            local_worktree: {
              status: unreadable
                ? ('unreadable' as const)
                : ('occupied' as const),
              paths: [resolve('/repo/linked')],
              reason: unreadable ? 'prunable path is absent' : null,
            },
          },
        },
        error: null,
      };
    },
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(removeCalled, true);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('a failed status probe blocks removal even with no other changes detected (Codex/Copilot review finding)', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: false, status: 128, stdout: '', stderr: 'boom' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.statusReadFailed, true);
  assert.equal(removeCalled, false);
  assert.equal(verdict.mutated, false);
  assert.match(verdict.result, /could not be fully verified/);
});

test('a submodule-only parent status does not create a pointless parent stash', () => {
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: cwd === resolve('/repo/linked') ? ' M submodule\n' : '',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.hasChanges, false);
  assert.equal(verdict.plan.stashes[0]?.stashed, false);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('an unstaged submodule HEAD difference stays in the parent scope', () => {
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            '+abc123def456abc123def456abc123def456abcd submodule (heads/main)\n',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: cwd === resolve('/repo/linked') ? ' M submodule\n' : '',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(
    verdict.plan.stashes[0]?.hasChanges,
    true,
    'a `+` submodule status changes the parent gitlink and must be preserved there',
  );
});

test('a `+` submodule preserves its private admin data even when no ref is unpushed', () => {
  const copied: string[] = [];
  const stashCounts = new Map<string, number>();
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'stash' && argv[1] === 'push') {
        stashCounts.set(cwd, (stashCounts.get(cwd) ?? 0) + 1);
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        const count = stashCounts.get(cwd) ?? 0;
        return {
          ok: true,
          status: 0,
          stdout: Array.from(
            { length: count },
            (_, index) => `stash@{${index}}: idd-lwr claim-x`,
          ).join('\n'),
          stderr: '',
        };
      }
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? '+abc123def456abc123def456abc123def456abcd submodule (heads/main)\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? ' M submodule\n'
              : cwd === resolve('/repo/linked/submodule')
                ? ' M changed.txt\n'
                : '',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'rev-parse' &&
        argv.includes('--absolute-git-dir')
      ) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/linked/.git/modules/submodule')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (_from, to) => copied.push(to),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(copied, [
    resolve('/tmp/preserve/submodule-gitdir/c3VibW9kdWxl'),
    resolve('/tmp/preserve/submodule-gitdir/c3VibW9kdWxl'),
  ]);
  assert.equal(
    verdict.plan.stashes.find((stash) => stash.scope === 'submodule')
      ?.hasChanges,
    true,
    'a changed `+` submodule keeps its own files in the submodule scope',
  );
  assert.equal(verdict.plan.removal?.ran, true);
});

test('late preservation rescans initialized submodule ignored files before removal', () => {
  const copied: Array<{
    to: string;
    sourceRoot: string | undefined;
    additionalSourceRoots: string[] | undefined;
  }> = [];
  let submoduleIgnoredScans = 0;
  let lastSubmoduleIgnoredStatus = '';
  const cleanedPaths = new Set<string>();
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        if (cwd === resolve('/repo/linked/submodule')) {
          // A per-batch recheck names its paths after `--` (issue #5224). It
          // re-reads what the cleanup scan just saw; it is not a new scan.
          if (argv.includes('--')) {
            return {
              ok: true,
              status: 0,
              stdout: lastSubmoduleIgnoredStatus,
              stderr: '',
            };
          }
          submoduleIgnoredScans += 1;
          lastSubmoduleIgnoredStatus =
            submoduleIgnoredScans === 1
              ? ''
              : submoduleIgnoredScans <= 3
                ? '!! cache.tmp\0'
                : submoduleIgnoredScans <= 5
                  ? '!! final-cache.tmp\0'
                  : '';
          return {
            ok: true,
            status: 0,
            stdout: lastSubmoduleIgnoredStatus,
            stderr: '',
          };
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: cwd === resolve('/repo/linked') ? ' M submodule\n' : '',
          stderr: '',
        };
      }
      if (argv[0] === 'clean') {
        cleanedPaths.add(
          join(
            resolve('/repo/linked/submodule'),
            String(argv.at(-1)).replace(':(literal)', ''),
          ),
        );
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'rev-parse' &&
        argv.includes('--absolute-git-dir')
      ) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/primary/.git/modules/submodule')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (_from, to, sourceRoot, additionalSourceRoots) =>
      copied.push({ to, sourceRoot, additionalSourceRoots }),
    pathExists: (path) => !cleanedPaths.has(path),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(copied, [
    {
      to: resolve('/tmp/preserve/ignored/submodule/cache.tmp'),
      sourceRoot: resolve('/repo/linked'),
      additionalSourceRoots: [
        resolve('/repo/linked'),
        resolve('/repo/linked/submodule'),
        resolve('/repo/primary/.git/worktrees/linked'),
        resolve('/repo/primary/.git/modules/submodule'),
      ],
    },
    {
      to: resolve(
        '/tmp/preserve/ignored/final-removal/submodule/final-cache.tmp',
      ),
      sourceRoot: resolve('/repo/linked'),
      additionalSourceRoots: [
        resolve('/repo/linked'),
        resolve('/repo/linked/submodule'),
        resolve('/repo/primary/.git/worktrees/linked'),
        resolve('/repo/primary/.git/modules/submodule'),
      ],
    },
  ]);
  assert.equal(submoduleIgnoredScans, 8);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('records partial ignored-file copies and blocks removal when a later copy fails', () => {
  let copyCalls = 0;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        return {
          ok: true,
          status: 0,
          stdout: '!! first.tmp\0!! second.tmp\0',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv);
    },
    copyPath: (_from, to) => {
      copyCalls += 1;
      if (to.endsWith('second.tmp')) {
        throw new Error('synthetic copy failure');
      }
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(copyCalls, 2);
  assert.equal(verdict.plan.ignoredFilesScanFailed, true);
  assert.equal(verdict.plan.ignoredFilesCopied[0]?.copiedTo !== null, true);
  assert.equal(
    verdict.plan.ignoredFilesCopied[1]?.copiedTo,
    resolve('/tmp/preserve/ignored/second.tmp'),
  );
  assert.equal(verdict.plan.ignoredFilesCopied[1]?.copyFailed, true);
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.plan.removal, null);
});

test('late preservation refreshes uninitialized submodule copies before removal', () => {
  const copied: Array<{
    to: string;
    additionalSourceRoots: string[] | undefined;
  }> = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? '-0000000000000000000000000000000000000000 uninitialized\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/primary/.git/worktrees/linked')}\n`,
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    pathExists: (path) =>
      !path.includes(join('/.git/worktrees/linked/modules/')),
    copyPath: (_from, to, _sourceRoot, additionalSourceRoots) =>
      copied.push({ to, additionalSourceRoots }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(copied.length, 3);
  assert.equal(copied[0]?.to, copied[1]?.to);
  assert.deepEqual(copied[0]?.additionalSourceRoots, [
    resolve('/repo/primary/.git/worktrees/linked'),
  ]);
  assert.deepEqual(copied[1]?.additionalSourceRoots, [
    resolve('/repo/primary/.git/worktrees/linked'),
  ]);
  assert.deepEqual(copied[2]?.additionalSourceRoots, [
    resolve('/repo/primary/.git/worktrees/linked'),
  ]);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('late preservation discovers an uninitialized submodule that appears after the initial scan', () => {
  let submoduleStatusCalls = 0;
  const copied: string[] = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        if (cwd === resolve('/repo/linked')) submoduleStatusCalls += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? '-0000000000000000000000000000000000000000 late-submodule\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/primary/.git/worktrees/linked')}\n`,
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    pathExists: (path) =>
      path === resolve('/repo/linked') ||
      (path === resolve('/repo/linked/late-submodule') &&
        submoduleStatusCalls >= 2) ||
      path.startsWith(resolve('/tmp/preserve')),
    copyPath: (_from, to) => copied.push(to),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(submoduleStatusCalls, 3);
  assert.equal(copied.length, 2);
  assert.equal(verdict.plan.uninitializedSubmodules[0]?.path, 'late-submodule');
  assert.equal(verdict.plan.uninitializedSubmodules[0]?.copiedTo, copied[0]);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('late preservation rejects an uninitialized submodule that becomes initialized', () => {
  let submoduleStatusCalls = 0;
  let removeCalled = false;
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        if (cwd === resolve('/repo/linked')) submoduleStatusCalls += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? submoduleStatusCalls === 1
                ? '-abc123 late-submodule\n'
                : ' abc123 late-submodule (heads/main)\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv, cwd);
    },
    pathExists: (path) =>
      path === resolve('/repo/linked') ||
      path === resolve('/repo/linked/late-submodule') ||
      path.startsWith(resolve('/tmp/preserve')),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(submoduleStatusCalls, 2);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /became initialized before removal/);
});

test('late preservation rejects an unreadable ownership suffix after refresh', () => {
  let confirmCalls = 0;
  let removeCalled = false;
  const deps = fakeDeps({
    confirmBlock: () => {
      confirmCalls += 1;
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason:
            confirmCalls >= 4
              ? 'stale-claim-local-worktree-unreadable'
              : 'stale-claim-local-worktree-occupied',
          active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
          evidence: {
            local_worktree: {
              status: confirmCalls >= 4 ? 'unreadable' : 'occupied',
              paths: [resolve('/repo/linked')],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? '-0000000000000000000000000000000000000000 uninitialized\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: () => {},
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(confirmCalls, 4);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /changed during late preservation/);
});

test('preserves nested deinitialized submodule admin data', () => {
  const copied: Array<{ from: string; to: string }> = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? ' abc123def456abc123def456abc123def456abcd parent (heads/main)\n-0000000000000000000000000000000000000000 parent/child\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (from, to) => copied.push({ from, to }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.ok(
    copied.some(
      ({ from, to }) =>
        from ===
          resolve(
            '/repo/primary/.git/worktrees/linked/modules/parent/modules/child',
          ) &&
        to === resolve('/tmp/preserve/submodule-gitdir/cGFyZW50L2NoaWxk'),
    ),
  );
  assert.equal(verdict.plan.removal?.ran, true);
});

test('preserves slash-containing deinitialized submodule admin data', () => {
  const copied: Array<{ from: string; to: string }> = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? '-0000000000000000000000000000000000000000 libs/parent\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (from, to) => copied.push({ from, to }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.ok(
    copied.some(
      ({ from, to }) =>
        from ===
          resolve('/repo/primary/.git/worktrees/linked/modules/libs/parent') &&
        to ===
          resolve(
            '/tmp/preserve/submodule-gitdir',
            Buffer.from('libs/parent').toString('base64url'),
          ),
    ),
  );
  assert.equal(verdict.plan.removal?.ran, true);
});

test('late preservation refuses a claim change before removal', () => {
  let confirmCalls = 0;
  let removeCalled = false;
  const deps = fakeDeps({
    confirmBlock: () => {
      confirmCalls += 1;
      const claimId = confirmCalls >= 4 ? 'claim-y' : 'claim-x';
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: 'stale-claim-local-worktree-occupied',
          active_claim: { claim_id: claimId, branch: 'issue/1-task' },
          evidence: {
            local_worktree: {
              status: 'occupied',
              paths: [resolve('/repo/linked')],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? '-0000000000000000000000000000000000000000 uninitialized\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: () => {},
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(confirmCalls, 4);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /changed during late preservation/);
});

test('ordinary linked removal rechecks claim identity immediately before removal', () => {
  let confirmCalls = 0;
  let removeCalled = false;
  const deps = fakeDeps({
    confirmBlock: () => {
      confirmCalls += 1;
      return {
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: 'stale-claim-local-worktree-occupied',
          active_claim: {
            claim_id: confirmCalls >= 4 ? 'claim-y' : 'claim-x',
            branch: 'issue/1-task',
          },
          evidence: {
            local_worktree: {
              status: 'occupied',
              paths: [resolve('/repo/linked')],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(confirmCalls, 4);
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /immediately before removal/);
});

test('a staged superproject gitlink is not excluded as a submodule-only change', () => {
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: cwd === resolve('/repo/linked') ? 'M  submodule\n' : '',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(
    verdict.plan.stashes[0]?.hasChanges,
    true,
    'a staged gitlink must remain in the parent preservation scope',
  );
});

test('captures ignored files before stash can change the ignore rules', () => {
  const events: string[] = [];
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        return {
          ok: true,
          status: 0,
          stdout: '!! secret.env\0 M .gitignore\0',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: ' M .gitignore\n',
          stderr: '',
        };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        events.push('stash');
      }
      return cleanRepoRunGit(argv);
    },
    copyPath: () => events.push('copy'),
  });
  runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(events.slice(0, 2), ['copy', 'stash']);
});

test('rescans ignored files immediately before ordinary linked removal', () => {
  let ignoredScanCalls = 0;
  let lastIgnoredStatus = '';
  let removalAttempted = false;
  const copied: string[] = [];
  const cleanedPaths = new Set<string>();
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        // A per-batch recheck names its paths after `--` (issue #5224). It
        // re-reads what the cleanup scan just saw; it is not a new scan.
        if (argv.includes('--')) {
          return { ok: true, status: 0, stdout: lastIgnoredStatus, stderr: '' };
        }
        ignoredScanCalls += 1;
        lastIgnoredStatus =
          ignoredScanCalls === 1
            ? ''
            : ignoredScanCalls <= 3
              ? '!! late.env\0'
              : ignoredScanCalls <= 5
                ? '!! final.env\0'
                : ignoredScanCalls <= 7
                  ? '!! after-confirm.env\0'
                  : ignoredScanCalls === 9
                    ? '!! after-final-confirmation.env\0'
                    : '';
        return { ok: true, status: 0, stdout: lastIgnoredStatus, stderr: '' };
      }
      if (argv[0] === 'clean') {
        cleanedPaths.add(
          join(
            resolve('/repo/linked'),
            String(argv.at(-1)).replace(':(literal)', ''),
          ),
        );
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removalAttempted = true;
      }
      return cleanRepoRunGit(argv);
    },
    copyPath: (_from, to) => copied.push(to),
    pathExists: (path) => !cleanedPaths.has(path),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(ignoredScanCalls, 9);
  assert.deepEqual(copied, [
    resolve('/tmp/preserve/ignored/late.env'),
    resolve('/tmp/preserve/ignored/final-removal/final.env'),
    resolve(
      '/tmp/preserve/ignored/final-removal-after-confirm/after-confirm.env',
    ),
    resolve('/tmp/preserve/ignored/after-final-confirmation.env'),
  ]);
  assert.equal(
    verdict.plan.ignoredFilesCopied.at(-1)?.path,
    'after-final-confirmation.env',
  );
  assert.equal(removalAttempted, true);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('stops removal when a preserved ignored backup changes before cleanup', () => {
  let destinationReads = 0;
  let removalAttempted = false;
  let cleaned = false;
  const cleanedPaths = new Set<string>();
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        return { ok: true, status: 0, stdout: '!! secret.env\0', stderr: '' };
      }
      if (argv[0] === 'clean') {
        cleaned = true;
        cleanedPaths.add(
          join(
            resolve('/repo/linked'),
            String(argv.at(-1)).replace(':(literal)', ''),
          ),
        );
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removalAttempted = true;
      }
      return cleanRepoRunGit(argv);
    },
    pathExists: (path) => !cleanedPaths.has(path),
    readPathFingerprint: (path) => {
      if (String(path).startsWith(`${resolve('/tmp/preserve')}${sep}`)) {
        destinationReads += 1;
        return destinationReads === 1 ? 'recorded-backup' : 'tampered-backup';
      }
      return 'source-stable';
    },
    copyPath: () => {},
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(cleaned, false);
  assert.equal(removalAttempted, false);
  assert.match(
    verdict.result,
    /no longer verifies fresh|backup changed|preservation artifact/,
  );
});

test('verifies only the newest ignored snapshot after a refresh', () => {
  let removalAttempted = false;
  let sourceVisible = true;
  let generation = 1;
  let visibleTopLevelScans = 0;
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        const topLevel = cwd === undefined || cwd === resolve('/repo/linked');
        if (topLevel && sourceVisible) {
          visibleTopLevelScans += 1;
          // The second top-level scan refreshes the same ignored path after
          // the initial copy. Reverify then runs before cleanup, while the
          // source is still present, so an older fingerprint must not veto
          // the newest snapshot.
          if (visibleTopLevelScans === 2) generation = 2;
          return {
            ok: true,
            status: 0,
            stdout: '!! secret.env\0',
            stderr: '',
          };
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'clean') {
        if (String(argv.at(-1)).includes('secret.env')) sourceVisible = false;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removalAttempted = true;
      }
      return cleanRepoRunGit(argv, cwd);
    },
    pathExists: (path) =>
      path === resolve('/repo/linked/secret.env') ? sourceVisible : true,
    readPathFingerprint: (path) =>
      String(path).startsWith(`${resolve('/tmp/preserve')}${sep}`)
        ? 'dest-stable'
        : `source-v${generation}`,
    copyPath: () => {},
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(
    removalAttempted,
    true,
    `${verdict.result} (visible scans: ${visibleTopLevelScans}, generation: ${generation})`,
  );
  assert.equal(verdict.plan.removal?.ran, true);
  assert.equal(
    verdict.plan.ignoredFilesCopied.some(
      (entry) =>
        entry.path === 'secret.env' && entry.sourceFingerprint === 'source-v1',
    ),
    true,
  );
  assert.equal(
    verdict.plan.ignoredFilesCopied.some(
      (entry) =>
        entry.path === 'secret.env' && entry.sourceFingerprint === 'source-v2',
    ),
    true,
    `visibleScans=${visibleTopLevelScans} gen=${generation} fingers=${verdict.plan.ignoredFilesCopied
      .map((entry) => entry.sourceFingerprint)
      .join(',')} result=${verdict.result}`,
  );
});

test('blocks cleanup when a preserved ignored source changes after its copy', () => {
  let fingerprintCalls = 0;
  let ignoredScans = 0;
  let removalAttempted = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        ignoredScans += 1;
        return {
          ok: true,
          status: 0,
          stdout: ignoredScans === 1 ? '!! race.env\0' : '',
          stderr: '',
        };
      }
      if (argv[0] === 'clean') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removalAttempted = true;
      }
      return cleanRepoRunGit(argv);
    },
    readPathFingerprint: (path) => {
      if (String(path).startsWith(`${resolve('/tmp/preserve')}${sep}`))
        return 'backup-stable';
      fingerprintCalls += 1;
      // The copy records a matching before/after pair. The next source read
      // is the post-copy check and must observe the edit.
      return fingerprintCalls <= 2 ? 'before-change' : 'after-change';
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(removalAttempted, false);
  assert.match(
    verdict.result,
    /changed contents or identity|no longer verifies fresh|preservation artifact disappeared/,
  );
});

test('blocks ignored preservation when the source changes during its copy', () => {
  let fingerprintCalls = 0;
  let copyCalls = 0;
  let removalAttempted = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        return {
          ok: true,
          status: 0,
          stdout: '!! race.env\0',
          stderr: '',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removalAttempted = true;
      }
      return cleanRepoRunGit(argv);
    },
    readPathFingerprint: () => {
      fingerprintCalls += 1;
      return fingerprintCalls === 1 ? 'before-copy' : 'after-copy';
    },
    copyPath: () => {
      copyCalls += 1;
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(copyCalls, 1);
  assert.equal(removalAttempted, false);
  assert.equal(
    verdict.plan.ignoredFilesCopied.some((entry) => entry.copyFailed),
    true,
  );
});

test('linked removal rechecks routing after final ignored-file cleanup', () => {
  let ignoredScanCalls = 0;
  let lastIgnoredStatus = '';
  let finalScanComplete = false;
  let removalAttempted = false;
  const cleanedPaths = new Set<string>();
  const deps = fakeDeps({
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-occupied',
        active_claim: {
          claim_id: finalScanComplete ? 'claim-y' : 'claim-x',
          branch: finalScanComplete ? 'issue/2-other' : 'issue/1-task',
        },
        evidence: {
          local_worktree: {
            status: 'occupied',
            paths: [resolve('/repo/linked')],
            reason: null,
          },
        },
      },
      error: null,
    }),
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        // A per-batch recheck names its paths after `--` (issue #5224). It
        // re-reads what the cleanup scan just saw; it is not a new scan.
        if (argv.includes('--')) {
          return { ok: true, status: 0, stdout: lastIgnoredStatus, stderr: '' };
        }
        ignoredScanCalls += 1;
        if (ignoredScanCalls === 4) finalScanComplete = true;
        lastIgnoredStatus =
          ignoredScanCalls === 1
            ? ''
            : ignoredScanCalls <= 3
              ? '!! late.env\0'
              : '!! final.env\0';
        return { ok: true, status: 0, stdout: lastIgnoredStatus, stderr: '' };
      }
      if (argv[0] === 'clean') {
        cleanedPaths.add(
          join(
            resolve('/repo/linked'),
            String(argv.at(-1)).replace(':(literal)', ''),
          ),
        );
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removalAttempted = true;
      }
      return cleanRepoRunGit(argv);
    },
    copyPath: () => {},
    pathExists: (path) => !cleanedPaths.has(path),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(ignoredScanCalls, 5);
  assert.equal(removalAttempted, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /changed after final ignored-file cleanup/);
});

test('linked removal rechecks routing after an empty final confirmation scan', () => {
  let ignoredScanCalls = 0;
  let finalScanComplete = false;
  let removalAttempted = false;
  const deps = fakeDeps({
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-occupied',
        active_claim: {
          claim_id: finalScanComplete ? 'claim-y' : 'claim-x',
          branch: finalScanComplete ? 'issue/2-other' : 'issue/1-task',
        },
        evidence: {
          local_worktree: {
            status: 'occupied',
            paths: [resolve('/repo/linked')],
            reason: null,
          },
        },
      },
      error: null,
    }),
    runGit: (argv) => {
      if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
        ignoredScanCalls += 1;
        if (ignoredScanCalls === 4) finalScanComplete = true;
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removalAttempted = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(ignoredScanCalls, 4);
  assert.equal(removalAttempted, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(
    verdict.result,
    /changed after the final confirmation preservation/,
  );
});

test('a failed stash-list probe blocks removal before trusting clean or stashed state', () => {
  let stashListCalls = 0;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: ' M tracked.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        stashListCalls += 1;
        return stashListCalls === 1
          ? { ok: true, status: 0, stdout: '', stderr: '' }
          : { ok: false, status: 128, stdout: '', stderr: 'stash unavailable' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.stashListReadFailed, true);
  assert.equal(verdict.plan.removal?.ran, undefined);
  assert.match(verdict.result, /could not be fully verified/);
});

test('a failed `git submodule status` list blocks removal instead of silently reading as no submodules (advisor-caught gap)', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return { ok: false, status: 128, stdout: '', stderr: 'boom' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.submoduleListFailed, true);
  assert.equal(removeCalled, false);
  assert.equal(verdict.mutated, false);
  assert.match(verdict.result, /could not be fully verified/);
});

test('malformed `git submodule status` output blocks removal instead of dropping a submodule', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: 'not a submodule record\n',
          stderr: '',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.submoduleListFailed, true);
  assert.equal(removeCalled, false);
  assert.match(verdict.result, /could not be fully verified/);
});

test('unsafe `git submodule status` paths fail closed before preservation mutation (Copilot review finding)', () => {
  let removeCalled = false;
  let stashPushCalled = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout: ' abc123def456abc123def456abc123def456abcd ../../outside\n',
          stderr: '',
        };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        stashPushCalled = true;
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.submoduleListFailed, true);
  assert.equal(stashPushCalled, false);
  assert.equal(removeCalled, false);
  assert.equal(verdict.mutated, false);
  assert.match(verdict.result, /could not be fully verified/);
});

test('step 4 stops removal when the fresh claim/branch identity no longer matches step 1 (Copilot review finding)', () => {
  const deps = fakeDeps({
    confirmBlock: (() => {
      let call = 0;
      return () => {
        call += 1;
        return {
          ok: true,
          routing: {
            state: 'local_worktree_occupied',
            reason: 'stale-claim-local-worktree-occupied',
            // First call (step 1) recovers claim-x; the recheck (step 4)
            // now reports a DIFFERENT claim occupying the same path --
            // simulating the issue moving to another stale/legacy claim
            // while this session waited for the clone lock.
            active_claim: {
              claim_id: call === 1 ? 'claim-x' : 'claim-y',
              branch: 'issue/1-task',
            },
            evidence: {
              local_worktree: {
                status: 'occupied',
                paths: [resolve('/repo/linked')],
                reason: null,
              },
            },
          },
          error: null,
        };
      };
    })(),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.removal?.ran, false);
  assert.equal(verdict.ready, false);
  assert.match(verdict.result, /claim being recovered changed since step 1/);
});

test('step 4 stops removal when a preservation artifact no longer verifies fresh under the clone lock (Copilot review finding)', () => {
  // Call order for `git stash list` against the single stashed scope:
  // 1st = baseline (pre-push, empty); 2nd = post-push verify (one tagged
  // entry -- so the pre-lock `preservationVerified` check passes); 3rd =
  // the FRESH re-check inside the clone lock, which finds it gone again --
  // simulating a concurrent pop/drop in the lock-wait window.
  let stashListCalls = 0;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: ' M tracked.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        stashListCalls += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            stashListCalls === 2
              ? 'stash@{0}: On issue/1-task: idd-lwr claim-x'
              : '',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.stashed, true);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /no longer verifies fresh under the clone lock/);
});

test('fresh stash verification rejects a stale duplicate tag after the new stash disappears', () => {
  let stashListCalls = 0;
  const tag = 'idd-lwr claim-x';
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: ' M tracked.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        stashListCalls += 1;
        const one = `stash@{0}: On issue/1-task: ${tag}`;
        const two = `${one}\nstash@{1}: On issue/1-task: ${tag}`;
        return {
          ok: true,
          status: 0,
          stdout: stashListCalls === 2 ? `${two}\n` : `${one}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.baselineCount, 1);
  assert.equal(verdict.plan.stashes[0]?.verifiedCount, 2);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /no longer verifies fresh under the clone lock/);
});

test('fresh preservation verification rejects a copied artifact redirected into the target', () => {
  let redirected = false;
  let removeCalled = false;
  const copiedIgnoredFile = resolve('/tmp/preserve/ignored/.env');
  const deps = fakeDeps({
    acquireCloneLock: () => {
      redirected = true;
      return { path: resolve('/repo/.idd-clone.lock'), token: 'tok' };
    },
    ensurePreserveDir: () => resolve('/tmp/preserve'),
    runGit: (argv) => {
      if (argv[0] === 'status' && argv.includes('--porcelain=v1')) {
        return { ok: true, status: 0, stdout: '!! .env\0', stderr: '' };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
    realpathOrNull: (path) =>
      redirected && path === copiedIgnoredFile
        ? resolve('/repo/linked/.git/redirected-artifact')
        : path,
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(removeCalled, false);
  assert.equal(verdict.plan.removal, null);
  assert.match(verdict.result, /step 3 preservation/);
});

for (const operationCase of [
  { kind: 'merge', cleanup: ['merge', '--abort'] },
  { kind: 'rebase', cleanup: ['rebase', '--quit'] },
  { kind: 'cherry-pick', cleanup: ['cherry-pick', '--abort'] },
  { kind: 'bisect', cleanup: ['bisect', 'reset'] },
] as const) {
  test(`primary-worktree cleanup clears ${operationCase.kind} before checkout`, () => {
    const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-operation-'));
    const operationRoot = join(root, '.git');
    const rebaseDir = join(operationRoot, 'rebase-merge');
    const bisectLog = join(operationRoot, 'BISECT_LOG');
    const bisectStart = join(operationRoot, 'BISECT_START');
    let operationActive = true;
    let confirmCalls = 0;
    const events: string[] = [];
    let rebaseResetArgv: string[] | null = null;
    try {
      if (operationCase.kind === 'rebase') {
        mkdirSync(rebaseDir, { recursive: true });
        writeFileSync(join(rebaseDir, 'orig-head'), 'pre-operation-sha\n');
      }
      if (operationCase.kind === 'bisect') {
        mkdirSync(operationRoot, { recursive: true });
        writeFileSync(bisectLog, 'bisect\n');
        writeFileSync(bisectStart, 'issue/1-task\n');
      }
      const deps = fakeDeps({
        cwd: () => root,
        listWorktreeRecords: () => [
          {
            path: root,
            branchRef: 'refs/heads/main',
            detached: false,
            bare: false,
            locked: false,
            prunable: false,
          },
        ],
        pathExists: (path) => path === root || existsSync(path),
        confirmBlock: () => {
          confirmCalls += 1;
          const occupied = confirmCalls < 4;
          return {
            ok: true,
            routing: {
              state: occupied ? 'local_worktree_occupied' : 'stale',
              reason: occupied
                ? 'stale-claim-local-worktree-occupied'
                : 'active-claim-stale',
              active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
              evidence: {
                local_worktree: {
                  status: occupied ? 'occupied' : 'absent',
                  paths: occupied ? [root] : [],
                  reason: null,
                },
              },
            },
            error: null,
          };
        },
        runGit: (argv, cwd) => {
          if (
            argv[0] === 'rev-parse' &&
            argv.includes('-q') &&
            argv.includes('MERGE_HEAD')
          ) {
            return operationCase.kind === 'merge' && operationActive
              ? { ok: true, status: 0, stdout: 'merge-head\n', stderr: '' }
              : { ok: false, status: 1, stdout: '', stderr: '' };
          }
          if (
            argv[0] === 'rev-parse' &&
            argv.includes('-q') &&
            argv.includes('CHERRY_PICK_HEAD')
          ) {
            return operationCase.kind === 'cherry-pick' && operationActive
              ? { ok: true, status: 0, stdout: 'cherry-head\n', stderr: '' }
              : { ok: false, status: 1, stdout: '', stderr: '' };
          }
          if (
            argv[0] === 'rev-parse' &&
            argv.includes('--git-path') &&
            argv.includes('rebase-merge')
          ) {
            return operationCase.kind === 'rebase' && operationActive
              ? { ok: true, status: 0, stdout: `${rebaseDir}\n`, stderr: '' }
              : { ok: true, status: 0, stdout: '', stderr: '' };
          }
          if (
            argv[0] === 'rev-parse' &&
            argv.includes('--git-path') &&
            argv.includes('rebase-apply')
          ) {
            return { ok: true, status: 0, stdout: '', stderr: '' };
          }
          if (
            argv[0] === 'rev-parse' &&
            argv.includes('--git-path') &&
            argv.includes('BISECT_LOG')
          ) {
            return operationCase.kind === 'bisect' && operationActive
              ? { ok: true, status: 0, stdout: `${bisectLog}\n`, stderr: '' }
              : { ok: true, status: 0, stdout: '', stderr: '' };
          }
          if (
            argv[0] === 'rev-parse' &&
            argv.includes('--git-path') &&
            argv.includes('BISECT_START')
          ) {
            return operationCase.kind === 'bisect' && operationActive
              ? {
                  ok: true,
                  status: 0,
                  stdout: `${bisectStart}\n`,
                  stderr: '',
                }
              : { ok: true, status: 0, stdout: '', stderr: '' };
          }
          if (
            argv[0] === 'rev-parse' &&
            argv.length === 2 &&
            argv[1] === 'issue/1-task'
          ) {
            return {
              ok: true,
              status: 0,
              stdout: 'pre-operation-sha\n',
              stderr: '',
            };
          }
          if (argv[0] === 'rev-parse' && argv.includes('HEAD')) {
            return {
              ok: true,
              status: 0,
              stdout: 'pre-operation-sha\n',
              stderr: '',
            };
          }
          if (
            argv[0] === 'rev-parse' &&
            argv.includes('--verify') &&
            argv.includes('refs/idd-lwr/issue/1-task')
          ) {
            return {
              ok: true,
              status: 0,
              stdout: 'pre-operation-sha\n',
              stderr: '',
            };
          }
          if (
            argv[0] === operationCase.cleanup[0] &&
            argv.slice(1).join(' ') === operationCase.cleanup.slice(1).join(' ')
          ) {
            events.push('cleanup');
            operationActive = false;
            if (operationCase.kind === 'rebase') {
              rmSync(rebaseDir, { recursive: true, force: true });
            }
            if (operationCase.kind === 'bisect') {
              rmSync(bisectLog, { force: true });
              rmSync(bisectStart, { force: true });
            }
            return { ok: true, status: 0, stdout: '', stderr: '' };
          }
          if (
            operationCase.kind === 'rebase' &&
            argv[0] === 'diff' &&
            argv.includes('--diff-filter=U')
          ) {
            return {
              ok: true,
              status: 0,
              stdout: 'conflict.txt\n',
              stderr: '',
            };
          }
          if (operationCase.kind === 'rebase' && argv[0] === 'reset') {
            events.push('index-reset');
            rebaseResetArgv = argv;
            return { ok: true, status: 0, stdout: '', stderr: '' };
          }
          if (argv[0] === 'checkout') {
            events.push('checkout');
          }
          if (argv[0] === 'update-ref') {
            return { ok: true, status: 0, stdout: '', stderr: '' };
          }
          return cleanRepoRunGit(argv, cwd);
        },
        checkLock: () => ({
          path: join(root, '.git/idd-claim.lock'),
          present: true,
          holder: {
            agentId: 'test-agent',
            claimId: 'claim-x',
            acquiredAt: '2026-09-27T00:00:00Z',
          },
        }),
        removeLockIfMatches: () => true,
      });
      const verdict = runLocalWorktreeRecovery(
        baseArgs({
          apply: true,
          operatorConfirmedNoLiveSession: true,
          worktree: root,
        }),
        deps,
      );
      assert.deepEqual(
        verdict.plan.inProgressOperation?.kind,
        operationCase.kind,
      );
      assert.equal(verdict.plan.removal?.ran, true);
      assert.ok(events.indexOf('cleanup') >= 0);
      if (operationCase.kind === 'rebase') {
        assert.ok(events.indexOf('index-reset') >= 0);
        assert.ok(events.indexOf('index-reset') < events.indexOf('checkout'));
        assert.deepEqual(rebaseResetArgv, ['reset', '--hard']);
      }
      assert.ok(events.indexOf('checkout') >= 0);
      assert.ok(events.indexOf('cleanup') < events.indexOf('checkout'));
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test('primary-worktree cleanup clears an in-progress submodule operation before checkout', () => {
  const root = mkdtempSync(
    join(tmpdir(), 'idd-lwr-primary-submodule-operation-'),
  );
  const submodulePath = join(root, 'submodule');
  const submoduleGitDir = join(submodulePath, '.git');
  const rebaseDir = join(submoduleGitDir, 'rebase-merge');
  const preserveDir = mkdtempSync(
    join(tmpdir(), 'idd-lwr-primary-submodule-preserve-'),
  );
  let operationActive = true;
  let submoduleRefWritten = false;
  let confirmCalls = 0;
  const events: string[] = [];
  try {
    mkdirSync(rebaseDir, { recursive: true });
    writeFileSync(join(rebaseDir, 'orig-head'), 'submodule-tip\n');
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      confirmBlock: () => {
        confirmCalls += 1;
        const occupied = confirmCalls < 4;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'stale',
            reason: occupied
              ? 'stale-claim-local-worktree-occupied'
              : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [root] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      pathExists: (path) =>
        path === root ||
        path === submodulePath ||
        path === submoduleGitDir ||
        path.startsWith(preserveDir) ||
        existsSync(path),
      realpathOrNull: (path) => path,
      readlinkOrNull: () => null,
      ensurePreserveDir: () => preserveDir,
      copyPath: (_from, to) => {
        mkdirSync(to, { recursive: true });
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'submodule' && argv[1] === 'status') {
          return {
            ok: true,
            status: 0,
            stdout:
              '+1234567890abcdef1234567890abcdef12345678 submodule (heads/main)\n',
            stderr: '',
          };
        }
        if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
          return {
            ok: true,
            status: 0,
            stdout: `${cwd === submodulePath ? submoduleGitDir : join(root, '.git')}\n`,
            stderr: '',
          };
        }
        if (
          argv[0] === 'rev-parse' &&
          argv.includes('-q') &&
          (argv.includes('MERGE_HEAD') || argv.includes('CHERRY_PICK_HEAD'))
        ) {
          return { ok: false, status: 1, stdout: '', stderr: '' };
        }
        if (argv[0] === 'rev-parse' && argv.includes('--git-path')) {
          if (
            cwd === submodulePath &&
            argv.includes('rebase-merge') &&
            operationActive
          ) {
            return {
              ok: true,
              status: 0,
              stdout: `${rebaseDir}\n`,
              stderr: '',
            };
          }
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'rev-parse' && argv.includes('HEAD')) {
          return {
            ok: true,
            status: 0,
            stdout: 'primary-head\n',
            stderr: '',
          };
        }
        if (argv[0] === 'rebase' && argv[1] === '--quit') {
          events.push('submodule-cleanup');
          operationActive = false;
          rmSync(rebaseDir, { recursive: true, force: true });
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (
          argv[0] === 'update-ref' &&
          cwd === submodulePath &&
          argv[1] === 'refs/idd-lwr/issue/1-task'
        ) {
          submoduleRefWritten = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (
          argv[0] === 'rev-parse' &&
          argv.includes('--verify') &&
          argv.includes('refs/idd-lwr/issue/1-task') &&
          cwd === submodulePath &&
          submoduleRefWritten
        ) {
          return {
            ok: true,
            status: 0,
            stdout: 'submodule-tip\n',
            stderr: '',
          };
        }
        if (argv[0] === 'ls-tree') {
          return {
            ok: true,
            status: 0,
            stdout: `160000 commit ${'a'.repeat(40)}\tsubmodule\0`,
            stderr: '',
          };
        }
        if (argv[0] === 'checkout') {
          events.push('checkout');
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => true,
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.deepEqual(verdict.plan.submoduleInProgressOperations, [
      {
        path: 'submodule',
        operation: { kind: 'rebase', tipSha: 'submodule-tip' },
      },
    ]);
    assert.equal(verdict.plan.removal?.ran, true);
    assert.deepEqual(events, ['submodule-cleanup', 'checkout']);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(preserveDir, { recursive: true, force: true });
  }
});

test('primary recovery refuses a fresh claim during post-checkout absence confirmation', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-fresh-claim-'));
  mkdirSync(join(root, '.git'), { recursive: true });
  let confirmCalls = 0;
  let lockRemoved = false;
  try {
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) => path === root || existsSync(path),
      confirmBlock: () => {
        confirmCalls += 1;
        const absent = confirmCalls >= 4;
        return {
          ok: true,
          routing: {
            state: absent ? 'non_inheritable' : 'local_worktree_occupied',
            reason: absent
              ? 'active-claim-non-stale'
              : 'stale-claim-local-worktree-occupied',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: absent ? 'absent' : 'occupied',
                paths: absent ? [] : [root],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'checkout') {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => {
        lockRemoved = true;
        return true;
      },
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(lockRemoved, false);
    assert.equal(verdict.plan.removal?.ran, false);
    assert.match(verdict.result, /same recovered claim\/branch absent/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery resumes after a post-checkout confirmation failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-resume-'));
  const preserveDir = `${root}-preserve`;
  const deinitializedSubmodulePath = join(root, 'vendor');
  mkdirSync(join(root, '.git'), { recursive: true });
  mkdirSync(deinitializedSubmodulePath);
  let checkoutDone = false;
  let firstAttempt = true;
  let primaryMarker: PrimaryRecoveryLockMarker | null = {
    phase: 'primary-checkout',
    worktree: root,
    claimId: 'claim-x',
    branch: 'issue/1-task',
    developmentBranch: 'main',
    releasedClaim: false,
  };
  let submoduleSyncCalls = 0;
  let submoduleUpdateCalls = 0;
  let ensurePreserveDirCalls = 0;
  let lockRemoved = false;
  const events: string[] = [];
  try {
    const deps = fakeDeps({
      cwd: () => root,
      resolveDevelopmentBranch: () =>
        firstAttempt ? 'main' : 'changed-config',
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) => path === root || existsSync(path),
      ensurePreserveDir: () => {
        ensurePreserveDirCalls += 1;
        if (!existsSync(preserveDir)) mkdirSync(preserveDir);
        return preserveDir;
      },
      confirmBlock: () => {
        if (!firstAttempt) {
          return {
            ok: true,
            routing: {
              state: 'unclaimed',
              reason: 'no-active-claim',
              active_claim: null,
              evidence: {
                local_worktree: {
                  status: 'absent',
                  paths: [],
                  reason: null,
                },
                released_claim: {
                  claim_id: 'claim-x',
                  branch: 'issue/1-task',
                },
              },
            },
            error: null,
          };
        }
        const postCheckoutFailure = checkoutDone;
        return {
          ok: true,
          routing: {
            state: postCheckoutFailure
              ? 'non_inheritable'
              : 'local_worktree_occupied',
            reason: postCheckoutFailure
              ? 'active-claim-non-stale'
              : 'stale-claim-local-worktree-occupied',
            active_claim: {
              claim_id: postCheckoutFailure ? 'claim-y' : 'claim-x',
              branch: postCheckoutFailure ? 'issue/2-other' : 'issue/1-task',
            },
            evidence: {
              local_worktree: {
                status: postCheckoutFailure ? 'absent' : 'occupied',
                paths: postCheckoutFailure ? [] : [root],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'submodule' && argv[1] === 'status') {
          return {
            ok: true,
            status: 0,
            stdout:
              cwd === root
                ? '-0000000000000000000000000000000000000000 vendor\n'
                : '',
            stderr: '',
          };
        }
        if (
          !firstAttempt &&
          cwd === deinitializedSubmodulePath &&
          argv[0] === 'status'
        ) {
          return {
            ok: false,
            status: 1,
            stdout: '',
            stderr: 'stale issue-branch submodule scope',
          };
        }
        if (argv[0] === 'checkout') {
          checkoutDone = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'submodule' && argv[1] === 'sync') {
          submoduleSyncCalls += 1;
        }
        if (argv[0] === 'submodule' && argv[1] === 'update') {
          submoduleUpdateCalls += 1;
        }
        return cleanRepoRunGit(argv, cwd);
      },
      copyPath: (_from, to) => {
        events.push(`copy:${to}`);
        mkdirSync(to, { recursive: true });
      },
      removePath: (path) => {
        events.push(`remove:${path}`);
        rmSync(path, { recursive: true, force: true });
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
          ...(primaryMarker === null ? {} : { primaryRecovery: primaryMarker }),
        },
      }),
      updatePrimaryRecoveryLockMarker: (_path, _expected, marker) => {
        primaryMarker = marker;
        return true;
      },
      removeLockIfMatches: () => {
        lockRemoved = true;
        return true;
      },
    });
    const firstVerdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
        preserveDir,
      }),
      deps,
    );
    assert.equal(firstVerdict.plan.removal?.ran, false);
    assert.match(firstVerdict.result, /same recovered claim\/branch absent/);
    assert.equal(firstVerdict.preserveDir, preserveDir);
    assert.equal(ensurePreserveDirCalls, 2);
    assert.notEqual(primaryMarker, null);
    assert.equal(typeof primaryMarker?.preservation, 'string');

    const savedManifest = JSON.parse(primaryMarker?.preservation ?? '') as {
      stashes: typeof firstVerdict.plan.stashes;
    };
    const savedRootStash = firstVerdict.plan.stashes[0];
    assert.ok(savedRootStash);
    savedManifest.stashes.push({ ...savedRootStash, scope: 'vendor' });
    const currentMarker = primaryMarker;
    assert.ok(currentMarker);
    primaryMarker = {
      ...currentMarker,
      preservation: JSON.stringify(savedManifest),
    };

    firstAttempt = false;
    mkdirSync(deinitializedSubmodulePath);
    const eventsBeforeResume = events.length;
    assert.equal(primaryMarker?.preserveDir, preserveDir);
    const savedPreservation = primaryMarker?.preservation;
    const dryRunVerdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: false,
        worktree: root,
        preserveDir,
      }),
      deps,
    );
    assert.equal(dryRunVerdict.step1.outcome, 'blocked-primary-resume');
    assert.equal(dryRunVerdict.preserveDir, preserveDir);
    assert.equal(dryRunVerdict.plan.removal?.developmentBranch, 'main');
    assert.equal(dryRunVerdict.plan.removal?.ran, false);
    assert.equal(primaryMarker?.preservation, savedPreservation);
    const resumedVerdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
        preserveDir,
      }),
      deps,
    );
    assert.equal(resumedVerdict.step1.outcome, 'blocked-primary-resume');
    assert.equal(resumedVerdict.plan.removal?.developmentBranch, 'main');
    assert.equal(resumedVerdict.plan.removal?.ran, true);
    assert.equal(lockRemoved, true);
    assert.equal(submoduleSyncCalls, 2);
    assert.equal(submoduleUpdateCalls, 2);
    assert.equal(
      events
        .slice(eventsBeforeResume)
        .includes(`remove:${deinitializedSubmodulePath}`),
      false,
      'resume must not delete a development-branch directory for an issue-branch deinitialized submodule',
    );
    assert.equal(existsSync(deinitializedSubmodulePath), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(preserveDir, { recursive: true, force: true });
  }
});

test('primary recovery does not treat missing released evidence as a legacy release', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-missing-release-'));
  const preservation = JSON.stringify({
    inProgressOperation: null,
    submoduleInProgressOperations: [],
    stashes: [],
    uninitializedSubmodules: [],
    backupRefs: [],
    ignoredFilesCopied: [],
    ignoredFilesScanFailed: false,
    submoduleListFailed: false,
    submoduleAdminCopies: [],
    worktreeAdminCopy: null,
  });
  let lockRemoved = false;
  mkdirSync(join(root, '.git'), { recursive: true });
  try {
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      confirmBlock: () => ({
        ok: true,
        routing: {
          state: 'unclaimed',
          reason: 'no-active-claim',
          active_claim: null,
          evidence: {
            local_worktree: {
              status: 'absent',
              paths: [],
              reason: null,
            },
          },
        },
        error: null,
      }),
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: '',
          claimId: '',
          acquiredAt: '2026-09-28T00:00:00Z',
          primaryRecovery: {
            phase: 'primary-checkout',
            worktree: root,
            claimId: '',
            branch: 'issue/1-task',
            developmentBranch: 'main',
            releasedClaim: true,
            preserveDir: null,
            preservation,
          },
        },
      }),
      removeLockIfMatches: () => {
        lockRemoved = true;
        return true;
      },
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(lockRemoved, false);
    assert.equal(verdict.plan.removal, null);
    assert.match(verdict.result, /nothing to recover/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary legacy recovery reserves an absent lock before checkout', () => {
  const root = resolve('/repo/primary');
  let checkoutDone = false;
  let lockPresent = false;
  let primaryMarker: PrimaryRecoveryLockMarker | null = null;
  let lockRemoved = false;
  const deps = fakeDeps({
    cwd: () => root,
    listWorktreeRecords: () => [
      {
        path: root,
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    pathExists: (path) => path === root || path === `${root}/.git`,
    confirmBlock: () => ({
      ok: true,
      routing: checkoutDone
        ? {
            state: 'unclaimed',
            reason: 'legacy-released',
            active_claim: null,
            evidence: {
              local_worktree: {
                status: 'absent',
                paths: [],
                reason: null,
              },
              released_claim: {
                claim_id: null,
                branch: 'legacy-task',
              },
            },
          }
        : {
            state: 'local_worktree_occupied',
            reason: 'released-claim-local-worktree-occupied',
            active_claim: null,
            evidence: {
              local_worktree: {
                status: 'occupied',
                paths: [root],
                reason: null,
              },
              released_claim: {
                claim_id: null,
                branch: 'legacy-task',
              },
            },
          },
      error: null,
    }),
    runGit: (argv, cwd) => {
      if (argv[0] === 'checkout') checkoutDone = true;
      return cleanRepoRunGit(argv, cwd);
    },
    checkLock: () =>
      lockPresent
        ? {
            path: `${root}/.git/idd-claim.lock`,
            present: true,
            holder: {
              agentId: '',
              claimId: '',
              acquiredAt: '2026-09-28T00:00:00Z',
              ...(primaryMarker === null
                ? {}
                : { primaryRecovery: primaryMarker }),
            },
          }
        : {
            path: `${root}/.git/idd-claim.lock`,
            present: false,
          },
    updatePrimaryRecoveryLockMarker: (_path, expected, marker) => {
      if (!expected.present && marker !== null) {
        assert.equal(marker.claimId, '');
        assert.equal(marker.releasedClaim, true);
        lockPresent = true;
      }
      if (marker === null) {
        lockPresent = false;
      } else {
        primaryMarker = marker;
      }
      return true;
    },
    removeLockIfMatches: () => {
      lockRemoved = true;
      return true;
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: root,
    }),
    deps,
  );
  assert.equal(checkoutDone, true);
  assert.equal(lockRemoved, true);
  assert.equal(verdict.plan.removal?.ran, true, JSON.stringify(verdict));
});

test('primary recovery rechecks claim and lock identity immediately before checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-pre-checkout-'));
  mkdirSync(join(root, '.git'), { recursive: true });
  let confirmCalls = 0;
  let checkoutAttempted = false;
  let lockRemoved = false;
  try {
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) => path === root || existsSync(path),
      confirmBlock: () => {
        confirmCalls += 1;
        const changed = confirmCalls >= 3;
        return {
          ok: true,
          routing: {
            state: 'local_worktree_occupied',
            reason: 'stale-claim-local-worktree-occupied',
            active_claim: {
              claim_id: changed ? 'claim-y' : 'claim-x',
              branch: changed ? 'issue/2-other' : 'issue/1-task',
            },
            evidence: {
              local_worktree: {
                status: 'occupied',
                paths: [root],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'checkout') checkoutAttempted = true;
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => {
        lockRemoved = true;
        return true;
      },
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(confirmCalls, 3);
    assert.equal(checkoutAttempted, false);
    assert.equal(lockRemoved, false);
    assert.equal(verdict.plan.removal?.ran, false);
    assert.match(verdict.result, /immediately before checkout/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery resolves the development branch before preservation', () => {
  let mutationCalls = 0;
  const deps = fakeDeps({
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-occupied',
        active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
        evidence: {
          local_worktree: {
            status: 'occupied',
            paths: [resolve('/repo/primary')],
            reason: null,
          },
        },
      },
      error: null,
    }),
    resolveDevelopmentBranch: () => {
      throw new Error('local config is unreadable');
    },
    runGit: (argv) => {
      if (
        (argv[0] === 'stash' && argv[1] === 'push') ||
        argv[0] === 'update-ref' ||
        argv[0] === 'checkout'
      ) {
        mutationCalls += 1;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(mutationCalls, 0);
  assert.equal(verdict.mutated, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /before preservation/);
});

test('primary recovery verifies the development branch exists before preservation', () => {
  let preservationMutation = false;
  const deps = fakeDeps({
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-occupied',
        active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
        evidence: {
          local_worktree: {
            status: 'occupied',
            paths: [resolve('/repo/primary')],
            reason: null,
          },
        },
      },
      error: null,
    }),
    runGit: (argv) => {
      if (argv[0] === 'show-ref') {
        return {
          ok: false,
          status: 1,
          stdout: '',
          stderr: 'missing branch',
        };
      }
      if (
        (argv[0] === 'stash' && argv[1] === 'push') ||
        argv[0] === 'update-ref' ||
        argv[0] === 'checkout'
      ) {
        preservationMutation = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(preservationMutation, false);
  assert.equal(verdict.mutated, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /not available locally/);
});

test('primary dry-run verifies the development branch exists before removal', () => {
  const deps = fakeDeps({
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-occupied',
        active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
        evidence: {
          local_worktree: {
            status: 'occupied',
            paths: [resolve('/repo/primary')],
            reason: null,
          },
        },
      },
      error: null,
    }),
    runGit: (argv) =>
      argv[0] === 'show-ref'
        ? {
            ok: false,
            status: 1,
            stdout: '',
            stderr: 'missing branch',
          }
        : cleanRepoRunGit(argv),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ worktree: resolve('/repo/primary') }),
    deps,
  );
  assert.equal(verdict.mutated, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /not available locally/);
});

test('primary recovery does not abort a merge already cleared by stash', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-stash-merge-'));
  mkdirSync(join(root, '.git'), { recursive: true });
  let operationActive = true;
  let stashCreated = false;
  let confirmCalls = 0;
  let abortCalled = false;
  let submoduleUpdateCalled = false;
  try {
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) => path === root || existsSync(path),
      confirmBlock: () => {
        confirmCalls += 1;
        const occupied = confirmCalls < 4;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'stale',
            reason: occupied
              ? 'stale-claim-local-worktree-occupied'
              : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [root] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      runGit: (argv, cwd) => {
        if (
          argv[0] === 'rev-parse' &&
          argv.includes('-q') &&
          argv.includes('MERGE_HEAD')
        ) {
          return operationActive
            ? { ok: true, status: 0, stdout: 'merge-head\n', stderr: '' }
            : { ok: false, status: 1, stdout: '', stderr: '' };
        }
        if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (
          argv[0] === 'status' &&
          stashCreated &&
          argv.includes('--ignore-submodules=none')
        ) {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'status') {
          return {
            ok: true,
            status: 0,
            stdout: ' M tracked.txt\n',
            stderr: '',
          };
        }
        if (argv[0] === 'stash' && argv[1] === 'list') {
          return {
            ok: true,
            status: 0,
            stdout: stashCreated ? 'stash@{0}: On main: idd-lwr claim-x\n' : '',
            stderr: '',
          };
        }
        if (argv[0] === 'stash' && argv[1] === 'push') {
          stashCreated = true;
          operationActive = false;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'merge' && argv[1] === '--abort') {
          abortCalled = true;
          return {
            ok: false,
            status: 128,
            stdout: '',
            stderr: 'There is no merge to abort',
          };
        }
        if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
          return { ok: true, status: 0, stdout: `${root}/.git\n`, stderr: '' };
        }
        if (argv[0] === 'rev-parse' && argv.includes('HEAD')) {
          return { ok: true, status: 0, stdout: 'head-sha\n', stderr: '' };
        }
        if (argv[0] === 'rev-parse' && argv[1] === '--verify') {
          return { ok: true, status: 0, stdout: 'head-sha\n', stderr: '' };
        }
        if (argv[0] === 'checkout') {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'submodule' && argv[1] === 'update') {
          submoduleUpdateCalled = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => true,
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(abortCalled, false);
    assert.equal(submoduleUpdateCalled, true);
    assert.equal(verdict.plan.removal?.ran, true, JSON.stringify(verdict));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery retains its marker when checkout returns a failure', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-checkout-failure-'));
  mkdirSync(join(root, '.git'), { recursive: true });
  let primaryMarker: PrimaryRecoveryLockMarker | null = null;
  let checkoutAttempted = false;
  let markerClearAttempts = 0;
  let lockRemoved = false;
  try {
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) => path === root || existsSync(path),
      confirmBlock: () => ({
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: 'stale-claim-local-worktree-occupied',
          active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
          evidence: {
            local_worktree: {
              status: 'occupied',
              paths: [root],
              reason: null,
            },
          },
        },
        error: null,
      }),
      runGit: (argv, cwd) => {
        if (argv[0] === 'checkout') {
          checkoutAttempted = true;
          return {
            ok: false,
            status: 1,
            stdout: '',
            stderr: 'post-checkout hook failed',
          };
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
          ...(primaryMarker === null ? {} : { primaryRecovery: primaryMarker }),
        },
      }),
      updatePrimaryRecoveryLockMarker: (_path, _expected, marker) => {
        if (marker === null) markerClearAttempts += 1;
        primaryMarker = marker;
        return true;
      },
      removeLockIfMatches: () => {
        lockRemoved = true;
        return true;
      },
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(checkoutAttempted, true);
    assert.equal(markerClearAttempts, 0);
    assert.notEqual(primaryMarker, null);
    assert.equal(lockRemoved, false);
    assert.equal(verdict.plan.removal?.ran, false);
    assert.match(verdict.result, /recovery marker was retained for resume/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery stops when checkout leaves a detached or different branch', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-branch-verify-'));
  let confirmCalls = 0;
  let lockRemoved = false;
  let checkoutAttempted = false;
  try {
    mkdirSync(join(root, '.git'), { recursive: true });
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      confirmBlock: () => {
        confirmCalls += 1;
        const occupied = confirmCalls < 4;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'stale',
            reason: occupied
              ? 'stale-claim-local-worktree-occupied'
              : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [root] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'checkout') {
          checkoutAttempted = true;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'submodule' && argv[1] === 'update') {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'symbolic-ref') {
          return { ok: true, status: 0, stdout: 'release\n', stderr: '' };
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => {
        lockRemoved = true;
        return true;
      },
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(checkoutAttempted, true);
    assert.equal(lockRemoved, false);
    assert.equal(verdict.plan.removal?.ran, false);
    assert.match(verdict.result, /landed on release, not the configured/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery removes initialized submodules deleted by the target branch', () => {
  const root = mkdtempSync(
    join(tmpdir(), 'idd-lwr-primary-deleted-submodule-'),
  );
  const submodulePath = join(root, 'submodule');
  let submodulePresent = true;
  let submoduleStashCreated = false;
  let submoduleStashPushes = 0;
  let checkedOut = false;
  let confirmCalls = 0;
  const events: string[] = [];
  try {
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(submodulePath);
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) =>
        path === root ||
        path === join(root, '.git') ||
        path === join(root, '.git/modules/submodule') ||
        path.startsWith(resolve('/tmp/preserve')) ||
        (submodulePresent && path === submodulePath) ||
        existsSync(path),
      confirmBlock: () => {
        confirmCalls += 1;
        const occupied = confirmCalls < 4;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'stale',
            reason: occupied
              ? 'stale-claim-local-worktree-occupied'
              : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [root] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      runGit: (argv, cwd) => {
        if (
          cwd === submodulePath &&
          !submodulePresent &&
          argv[0] === 'stash' &&
          argv[1] === 'list'
        ) {
          return {
            ok: false,
            status: 128,
            stdout: '',
            stderr: 'submodule checkout was removed',
          };
        }
        if (argv[0] === 'submodule' && argv[1] === 'status') {
          return {
            ok: true,
            status: 0,
            stdout:
              cwd === root
                ? ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n'
                : '',
            stderr: '',
          };
        }
        if (argv[0] === 'stash' && argv[1] === 'push') {
          submoduleStashCreated = true;
          submoduleStashPushes += 1;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (
          argv[0] === 'stash' &&
          argv[1] === 'list' &&
          cwd === submodulePath &&
          submoduleStashCreated
        ) {
          return {
            ok: true,
            status: 0,
            stdout: Array.from(
              { length: submoduleStashPushes },
              (_, index) => `stash@{${index}}: idd-lwr claim-x`,
            ).join('\n'),
            stderr: '',
          };
        }
        if (argv[0] === 'status') {
          return {
            ok: true,
            status: 0,
            stdout:
              argv[1] === '--porcelain=v1'
                ? ''
                : cwd === root
                  ? checkedOut
                    ? ''
                    : ' M submodule\n'
                  : cwd === submodulePath
                    ? submoduleStashPushes > 0
                      ? ' M changed-after-initial-preservation.txt\n'
                      : ' M changed.txt\n'
                    : '',
            stderr: '',
          };
        }
        if (argv[0] === 'ls-tree') {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
          return {
            ok: true,
            status: 0,
            stdout:
              cwd === root
                ? `${resolve(root, '.git')}\n`
                : `${resolve(root, '.git/modules/submodule')}\n`,

            stderr: '',
          };
        }
        if (argv[0] === 'checkout') {
          checkedOut = true;
          events.push('checkout');
        }
        if (argv[0] === 'submodule' && argv[1] === 'sync') {
          events.push('submodule-sync');
        }
        if (argv[0] === 'submodule' && argv[1] === 'update') {
          events.push('submodule-update');
        }
        return cleanRepoRunGit(argv, cwd);
      },
      removePath: (path) => {
        events.push('remove-submodule');
        submodulePresent = false;
        rmSync(path, { recursive: true, force: true });
      },
      copyPath: (_from, _to, sourceRoot) => {
        if (sourceRoot === join(root, '.git', 'modules', 'submodule')) {
          events.push('copy-submodule-admin');
        }
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => true,
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(events.includes('copy-submodule-admin'), true);
    assert.equal(submoduleStashPushes, 2);
    assert.deepEqual(events.slice(-4), [
      'remove-submodule',
      'checkout',
      'submodule-sync',
      'submodule-update',
    ]);
    assert.equal(existsSync(submodulePath), false);
    assert.equal(verdict.plan.removal?.ran, true, JSON.stringify(verdict));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery stops when an initialized submodule tip changes late', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-late-tip-'));
  const submodulePath = join(root, 'submodule');
  let submoduleHeadReads = 0;
  let destructiveCall = false;
  let confirmCalls = 0;
  try {
    mkdirSync(join(root, '.git'), { recursive: true });
    mkdirSync(join(submodulePath, '.git'), { recursive: true });
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) =>
        path === root ||
        path === submodulePath ||
        path === join(root, '.git') ||
        path === join(submodulePath, '.git') ||
        path.startsWith(resolve('/tmp/preserve')),
      confirmBlock: () => {
        confirmCalls += 1;
        return {
          ok: true,
          routing: {
            state: 'local_worktree_occupied',
            reason: 'stale-claim-local-worktree-occupied',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: 'occupied',
                paths: [root],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'submodule' && argv[1] === 'status') {
          return {
            ok: true,
            status: 0,
            stdout:
              cwd === root
                ? ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n'
                : '',
            stderr: '',
          };
        }
        if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
          return {
            ok: true,
            status: 0,
            stdout:
              cwd === submodulePath
                ? `${submodulePath}/.git\n`
                : `${root}/.git\n`,
            stderr: '',
          };
        }
        if (argv[0] === 'rev-parse' && argv.includes('HEAD')) {
          if (cwd === submodulePath) {
            submoduleHeadReads += 1;
            return {
              ok: true,
              status: 0,
              stdout: `${submoduleHeadReads === 1 ? 'initial' : 'late'}-tip\n`,
              stderr: '',
            };
          }
          return { ok: true, status: 0, stdout: 'primary-tip\n', stderr: '' };
        }
        if (argv[0] === 'status') {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'worktree' && argv[1] === 'remove') {
          destructiveCall = true;
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => {
        destructiveCall = true;
        return true;
      },
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(confirmCalls, 2);
    assert.equal(submoduleHeadReads, 2);
    assert.equal(destructiveCall, false);
    assert.equal(verdict.plan.removal?.ran, false);
    assert.match(verdict.result, /changed its preserved tip or admin state/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('primary recovery removes late ignored files before reporting release', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-ignored-'));
  const preserveDir = mkdtempSync(
    join(tmpdir(), 'idd-lwr-primary-ignored-preserve-'),
  );
  const ignoredPath = join(root, 'stale*');
  const postCheckoutIgnoredPath = join(root, 'generated-during-checkout*');
  const finalIgnoredPath = join(root, 'generated-before-release*');
  let ignoredPresent = true;
  let postCheckoutIgnoredPresent = false;
  let finalIgnoredPresent = false;
  let ignoredScanCalls = 0;
  let lastIgnoredStatus = '';
  let confirmCalls = 0;
  let submoduleUpdateArgs: string[] = [];
  const events: string[] = [];
  try {
    mkdirSync(join(root, '.git'), { recursive: true });
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) =>
        path === root ||
        path === join(root, '.git') ||
        path.startsWith(preserveDir) ||
        (ignoredPresent && path === ignoredPath) ||
        (postCheckoutIgnoredPresent && path === postCheckoutIgnoredPath) ||
        (finalIgnoredPresent && path === finalIgnoredPath) ||
        existsSync(path),
      ensurePreserveDir: () => preserveDir,
      confirmBlock: () => {
        confirmCalls += 1;
        const occupied = confirmCalls < 4;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'stale',
            reason: occupied
              ? 'stale-claim-local-worktree-occupied'
              : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [root] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      copyPath: (_from, to) => {
        events.push(`copy:${to}`);
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
          // A per-batch recheck names its paths after `--` (issue #5224). It
          // re-reads what the cleanup scan just saw; it is not a new scan.
          if (argv.includes('--')) {
            return {
              ok: true,
              status: 0,
              stdout: lastIgnoredStatus,
              stderr: '',
            };
          }
          ignoredScanCalls += 1;
          if (ignoredScanCalls === 4) postCheckoutIgnoredPresent = true;
          if (ignoredScanCalls === 6) finalIgnoredPresent = true;
          lastIgnoredStatus =
            ignoredScanCalls === 1
              ? ''
              : ignoredScanCalls <= 3
                ? '!! stale*\0'
                : ignoredScanCalls <= 5
                  ? '!! generated-during-checkout*\0'
                  : '!! generated-before-release*\0';
          return {
            ok: true,
            status: 0,
            stdout: lastIgnoredStatus,
            stderr: '',
          };
        }
        if (argv[0] === 'clean') {
          events.push(
            `clean:${cwd}:${argv.slice(1, 3).join(' ')}:${argv.at(-1)}`,
          );
          ignoredPresent = false;
          postCheckoutIgnoredPresent = false;
          finalIgnoredPresent = false;
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
          return {
            ok: true,
            status: 0,
            stdout: `${root}/.git\n`,
            stderr: '',
          };
        }
        if (argv[0] === 'checkout') {
          events.push('checkout');
        }
        if (argv[0] === 'submodule' && argv[1] === 'update') {
          events.push('submodule-update');
          submoduleUpdateArgs = argv;
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => true,
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    assert.equal(ignoredScanCalls, 7);
    assert.equal(
      events.includes(`copy:${join(preserveDir, 'ignored', 'stale*')}`),
      true,
    );
    assert.equal(
      events.includes(
        `copy:${join(preserveDir, 'ignored', 'post-checkout', 'generated-during-checkout*')}`,
      ),
      true,
    );
    assert.equal(
      events.includes(
        `copy:${join(preserveDir, 'ignored', 'final-lock', 'generated-before-release*')}`,
      ),
      true,
    );
    assert.equal(ignoredPresent, false);
    assert.equal(finalIgnoredPresent, false);
    assert.deepEqual(submoduleUpdateArgs, [
      'submodule',
      'update',
      '--recursive',
    ]);
    assert.equal(verdict.plan.removal?.ran, true, JSON.stringify(verdict));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(preserveDir, { recursive: true, force: true });
  }
});

test('primary recovery removes unmerged fallback sources before checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-unmerged-'));
  const preserveDir = mkdtempSync(
    join(tmpdir(), 'idd-lwr-primary-unmerged-preserve-'),
  );
  const conflictPath = join(root, 'conflict.txt');
  const untrackedPath = join(root, 'ordinary.txt');
  let checkedOut = false;
  let confirmCalls = 0;
  const events: string[] = [];
  try {
    mkdirSync(join(root, '.git'), { recursive: true });
    writeFileSync(conflictPath, 'conflict\n');
    writeFileSync(untrackedPath, 'untracked\n');
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) =>
        path === root || path.startsWith(preserveDir) || existsSync(path),
      ensurePreserveDir: () => preserveDir,
      confirmBlock: () => {
        confirmCalls += 1;
        const occupied = confirmCalls < 4;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'stale',
            reason: occupied
              ? 'stale-claim-local-worktree-occupied'
              : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [root] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      copyPath: (from, to) => {
        events.push(`copy:${from}`);
        copyPathWithSafeSymlinks(from, to, root);
      },
      removePath: (path) => {
        events.push(`remove:${path}`);
        rmSync(path, { recursive: true, force: true });
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'status') {
          const status =
            checkedOut || argv[1] === '--porcelain=v1'
              ? ''
              : 'UU conflict.txt\n?? ordinary.txt\n';
          return { ok: true, status: 0, stdout: status, stderr: '' };
        }
        if (argv[0] === 'stash' && argv[1] === 'push') {
          return {
            ok: false,
            status: 1,
            stdout: 'conflict.txt: needs merge\n',
            stderr: '',
          };
        }
        if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
          return { ok: true, status: 0, stdout: `${root}/.git\n`, stderr: '' };
        }
        if (argv[0] === 'submodule' && argv[1] === 'status') {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'checkout') {
          events.push('checkout');
          checkedOut = true;
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => true,
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
        preserveDir,
      }),
      deps,
    );
    assert.equal(verdict.plan.removal?.ran, true, JSON.stringify(verdict));
    assert.equal(existsSync(conflictPath), false);
    assert.equal(existsSync(untrackedPath), false);
    assert.ok(events.indexOf(`remove:${untrackedPath}`) >= 0);
    assert.ok(
      events.indexOf(`remove:${untrackedPath}`) < events.indexOf('checkout'),
    );
    assert.equal(
      verdict.plan.stashes[0]?.unmergedFallbackCopiedSources.length,
      2,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(preserveDir, { recursive: true, force: true });
  }
});

test('primary recovery removes preserved deinitialized submodule paths before checkout', () => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-primary-submodule-'));
  const preserveDir = mkdtempSync(
    join(tmpdir(), 'idd-lwr-primary-submodule-preserve-'),
  );
  const submodulePath = join(root, 'vendor');
  let submodulePresent = true;
  let confirmCalls = 0;
  const events: string[] = [];
  try {
    mkdirSync(join(root, '.git'), { recursive: true });
    const deps = fakeDeps({
      cwd: () => root,
      listWorktreeRecords: () => [
        {
          path: root,
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      pathExists: (path) =>
        path === root ||
        path === join(root, '.git') ||
        path.startsWith(preserveDir) ||
        (submodulePresent && path === submodulePath),
      ensurePreserveDir: () => preserveDir,
      confirmBlock: () => {
        confirmCalls += 1;
        const occupied = confirmCalls < 4;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'stale',
            reason: occupied
              ? 'stale-claim-local-worktree-occupied'
              : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [root] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      },
      copyPath: (_from, to) => {
        events.push(`copy:${to}`);
        mkdirSync(to, { recursive: true });
      },
      removePath: (path) => {
        events.push(`remove:${path}`);
        submodulePresent = false;
      },
      runGit: (argv, cwd) => {
        if (argv[0] === 'submodule' && argv[1] === 'status') {
          return {
            ok: true,
            status: 0,
            stdout:
              cwd === root
                ? '-0000000000000000000000000000000000000000 vendor\n'
                : '',
            stderr: '',
          };
        }
        if (argv[0] === 'status' && argv[1] === '--porcelain=v1') {
          return { ok: true, status: 0, stdout: '', stderr: '' };
        }
        if (argv[0] === 'checkout') events.push('checkout');
        if (argv[0] === 'submodule' && argv[1] === 'sync') {
          events.push('submodule-sync');
        }
        if (argv[0] === 'submodule' && argv[1] === 'update') {
          events.push('submodule-update');
        }
        if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
          return { ok: true, status: 0, stdout: `${root}/.git\n`, stderr: '' };
        }
        return cleanRepoRunGit(argv, cwd);
      },
      checkLock: () => ({
        path: join(root, '.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      }),
      removeLockIfMatches: () => true,
    });
    const verdict = runLocalWorktreeRecovery(
      baseArgs({
        apply: true,
        operatorConfirmedNoLiveSession: true,
        worktree: root,
      }),
      deps,
    );
    const uninitializedCopy = `copy:${join(
      preserveDir,
      `uninitialized-${Buffer.from('vendor').toString('base64url')}`,
    )}`;
    assert.equal(
      events.filter((event) => event === uninitializedCopy).length,
      2,
    );
    assert.deepEqual(events.slice(-4), [
      `remove:${submodulePath}`,
      'checkout',
      'submodule-sync',
      'submodule-update',
    ]);
    assert.equal(submodulePresent, false);
    assert.equal(verdict.plan.removal?.ran, true, JSON.stringify(verdict));
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(preserveDir, { recursive: true, force: true });
  }
});

test('primary-worktree release only deletes a lock the fresh recheck positively observed', () => {
  let unlinkAttempted = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    cwd: () => resolve('/repo/primary'),
    checkLock: () => ({
      path: resolve('/repo/primary/.git/idd-claim.lock'),
      present: false,
    }),
    confirmBlock: (() => {
      let call = 0;
      return () => {
        call += 1;
        return {
          ok: true,
          routing: {
            state: 'local_worktree_occupied',
            reason: 'released-claim-local-worktree-occupied',
            active_claim: null,
            evidence: {
              released_claim: { claim_id: null, branch: 'issue/1-task' },
              local_worktree: {
                status: call <= 3 ? 'occupied' : 'absent',
                paths: call <= 3 ? [resolve('/repo/primary')] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      };
    })(),
    runGit: (argv) => {
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        unlinkAttempted = true;
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/primary/.git')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(verdict.primaryOrLinked, 'primary');
  assert.equal(verdict.plan.removal?.ran, true);
  assert.equal(
    unlinkAttempted,
    false,
    'must never attempt to resolve/delete a lock file the recheck found absent',
  );
});

test('primary-worktree release rechecks the complete status immediately before lock removal', () => {
  let lockRemoved = false;
  let checkoutDone = false;
  let finalStatusProbes = 0;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    cwd: () => resolve('/repo/primary'),
    confirmBlock: (() => {
      let calls = 0;
      return () => {
        calls += 1;
        const occupied = calls <= 3;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'stale',
            reason: occupied
              ? 'stale-claim-local-worktree-occupied'
              : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [resolve('/repo/primary')] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      };
    })(),
    runGit: (argv) => {
      if (argv[0] === 'checkout') checkoutDone = true;
      if (
        checkoutDone &&
        argv[0] === 'status' &&
        argv[1] === '--porcelain' &&
        argv.includes('--untracked-files=all')
      ) {
        finalStatusProbes += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            finalStatusProbes === 1
              ? ''
              : ' M created-after-final-confirmation.txt\n',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
    removeLockIfMatches: () => {
      lockRemoved = true;
      return true;
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(finalStatusProbes, 2);
  assert.equal(lockRemoved, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /after the last routing confirmation/);
});

test('primary-worktree release rechecks claim identity after the final status probe', () => {
  let checkLockCalls = 0;
  let finalStatusProbe = false;
  let checkoutDone = false;
  let lockRemoved = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    cwd: () => resolve('/repo/primary'),
    confirmBlock: (() => {
      let calls = 0;
      return () => {
        calls += 1;
        const occupied = calls <= 3;
        return {
          ok: true,
          routing: {
            state: occupied ? 'local_worktree_occupied' : 'unclaimed',
            reason: occupied
              ? 'released-claim-local-worktree-occupied'
              : 'no-active-claim',
            active_claim: null,
            evidence: {
              released_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
              local_worktree: {
                status: occupied ? 'occupied' : 'absent',
                paths: occupied ? [resolve('/repo/primary')] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      };
    })(),
    checkLock: () => {
      checkLockCalls += 1;
      const claimId = finalStatusProbe ? 'claim-y' : 'claim-x';
      return {
        path: resolve('/repo/primary/.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'test-agent',
          claimId,
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      };
    },
    runGit: (argv) => {
      if (argv[0] === 'checkout') checkoutDone = true;
      if (
        checkoutDone &&
        argv[0] === 'status' &&
        argv[1] === '--porcelain' &&
        argv.includes('--untracked-files=all')
      ) {
        finalStatusProbe = true;
      }
      return cleanRepoRunGit(argv);
    },
    removeLockIfMatches: () => {
      lockRemoved = true;
      return true;
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(finalStatusProbe, true);
  assert.equal(checkLockCalls, 7);
  assert.equal(lockRemoved, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /after the final status probe/);
});

test('primary-worktree release accepts a new-format claim after checkout', () => {
  // confirmBlock call sequence: 1 = step 1 (occupied, path included);
  // 2 = step 4's first recheck (still occupied, path included);
  // 3 = the immediate pre-checkout identity recheck (still occupied);
  // 4 = the post-checkout confirmAbsent check (new-format released claim,
  // absent path). The routing contract retains the released claim-id in
  // evidence after the active claim is gone. checkLock
  // call sequence: 1 = step 1; 2 = step 4's first recheck; 3 = immediate
  // pre-checkout identity recheck; 4 = the FINAL, post-checkout check, which
  // must see a lock created DURING the checkout window (simulating
  // another session racing in); 5 = the immediately-before-delete check; 6 =
  // the final ignored-file preservation check; 7 = the final status-probe
  // check. The post-checkout and immediately-before-delete checks must see
  // the current lock, not skip deletion based on a stale pre-checkout
  // observation.
  let confirmCalls = 0;
  let checkLockCalls = 0;
  let unlinkAttempted = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    cwd: () => resolve('/repo/primary'),
    checkLock: () => {
      checkLockCalls += 1;
      // Calls 1-3 are step 1, step 4's first recheck, and the immediate
      // pre-checkout recheck. Call 4 is the FINAL, post-checkout check and
      // call 5 is the immediately-before-delete check; call 6 is the final
      // ignored-file preservation check; call 7 is the final status-probe
      // check. All seven must observe the recovered claim's lock before
      // deletion is authorized.
      return {
        path: resolve('/repo/primary/.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'claude-a0b633a6',
          claimId: 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      };
    },
    removeLockIfMatches: () => {
      unlinkAttempted = true;
      return true;
    },
    confirmBlock: () => {
      confirmCalls += 1;
      return {
        ok: true,
        routing: {
          state: confirmCalls <= 3 ? 'local_worktree_occupied' : 'unclaimed',
          reason:
            confirmCalls <= 3
              ? 'released-claim-local-worktree-occupied'
              : 'no-active-claim',
          active_claim: null,
          evidence: {
            released_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            local_worktree: {
              status: confirmCalls <= 3 ? 'occupied' : 'absent',
              paths: confirmCalls <= 3 ? [resolve('/repo/primary')] : [],
              reason: null,
            },
          },
        },
        error: null,
      };
    },
    runGit: (argv) => {
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        unlinkAttempted = true;
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/primary/.git')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(checkLockCalls, 7);
  assert.equal(
    unlinkAttempted,
    true,
    'the post-checkout lock, not the earlier absent pre-checkout read, must drive the deletion attempt',
  );
  assert.equal(verdict.plan.removal?.ran, true);
});

test('primary-worktree release does not delete a lock replaced by another claim', () => {
  let checkLockCalls = 0;
  let unlinkAttempted = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    cwd: () => resolve('/repo/primary'),
    checkLock: () => {
      checkLockCalls += 1;
      return {
        path: resolve('/repo/primary/.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'someone-else',
          claimId: checkLockCalls === 3 ? 'claim-y' : 'claim-x',
          acquiredAt: '2026-09-27T00:00:00Z',
        },
      };
    },
    confirmBlock: (() => {
      let call = 0;
      return () => {
        call += 1;
        return {
          ok: true,
          routing: {
            state: call <= 3 ? 'local_worktree_occupied' : 'stale',
            reason:
              call <= 3
                ? 'stale-claim-local-worktree-occupied'
                : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              local_worktree: {
                status: call <= 3 ? 'occupied' : 'absent',
                paths: call <= 3 ? [resolve('/repo/primary')] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      };
    })(),
    runGit: (argv) => {
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        unlinkAttempted = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(checkLockCalls, 3);
  assert.equal(unlinkAttempted, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /identity changed immediately before checkout/);
});

test('primary-worktree release stops when the recovered claim lock disappears at final check', () => {
  let checkLockCalls = 0;
  let unlinkAttempted = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    cwd: () => resolve('/repo/primary'),
    checkLock: () => {
      checkLockCalls += 1;
      return checkLockCalls < 4
        ? {
            path: resolve('/repo/primary/.git/idd-claim.lock'),
            present: true,
            holder: {
              agentId: 'agent-x',
              claimId: 'claim-x',
              acquiredAt: '2026-09-27T00:00:00Z',
            },
          }
        : {
            path: resolve('/repo/primary/.git/idd-claim.lock'),
            present: false,
          };
    },
    confirmBlock: (() => {
      let call = 0;
      return () => {
        call += 1;
        return {
          ok: true,
          routing: {
            state: call <= 3 ? 'local_worktree_occupied' : 'stale',
            reason:
              call <= 3
                ? 'stale-claim-local-worktree-occupied'
                : 'active-claim-stale',
            active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
            evidence: {
              released_claim: { claim_id: null, branch: 'issue/1-task' },
              local_worktree: {
                status: call <= 3 ? 'occupied' : 'absent',
                paths: call <= 3 ? [resolve('/repo/primary')] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      };
    })(),
    runGit: (argv) => {
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        unlinkAttempted = true;
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/primary/.git')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(checkLockCalls, 4);
  assert.equal(unlinkAttempted, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /lock disappeared before the final check/);
});

test('primary legacy release refuses a non-legacy lock at the final check', () => {
  let checkLockCalls = 0;
  let unlinkAttempted = false;
  const deps = fakeDeps({
    listWorktreeRecords: () => [
      {
        path: resolve('/repo/primary'),
        branchRef: 'refs/heads/main',
        detached: false,
        bare: false,
        locked: false,
        prunable: false,
      },
    ],
    cwd: () => resolve('/repo/primary'),
    checkLock: () => {
      checkLockCalls += 1;
      return checkLockCalls < 4
        ? {
            path: resolve('/repo/primary/.git/idd-claim.lock'),
            present: false,
          }
        : {
            path: resolve('/repo/primary/.git/idd-claim.lock'),
            present: true,
            holder: {
              agentId: 'new-agent',
              claimId: 'new-claim',
              acquiredAt: '2026-09-27T00:01:00Z',
            },
          };
    },
    confirmBlock: (() => {
      let call = 0;
      return () => {
        call += 1;
        return {
          ok: true,
          routing: {
            state: 'local_worktree_occupied',
            reason: 'released-claim-local-worktree-occupied',
            active_claim: null,
            evidence: {
              released_claim: { claim_id: null, branch: 'issue/1-task' },
              local_worktree: {
                status: call <= 3 ? 'occupied' : 'absent',
                paths: call <= 3 ? [resolve('/repo/primary')] : [],
                reason: null,
              },
            },
          },
          error: null,
        };
      };
    })(),
    runGit: (argv) => {
      if (argv[0] === 'rev-parse' && argv.includes('--absolute-git-dir')) {
        unlinkAttempted = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({
      apply: true,
      operatorConfirmedNoLiveSession: true,
      worktree: resolve('/repo/primary'),
    }),
    deps,
  );
  assert.equal(checkLockCalls, 4);
  assert.equal(unlinkAttempted, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(verdict.result, /different claim-id/);
});

test('hard stash-push failure (not the verified unmerged-path case) blocks removal (Copilot review finding)', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: ' M tracked.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return {
          ok: false,
          status: 1,
          stdout: '',
          stderr: 'fatal: Unable to create temp file: Permission denied',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.hardStashFailure, true);
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackCopiedTo, null);
  assert.equal(removeCalled, false);
  assert.equal(verdict.mutated, false);
});

test('a genuinely unmerged-path stash failure still takes the copy-out fallback', () => {
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: '?? conflict.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return {
          ok: false,
          status: 1,
          stdout: 'conflict.txt: needs merge\n',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.hardStashFailure, false);
  assert.equal(
    verdict.plan.stashes[0]?.unmergedFallbackCopiedTo !== null,
    true,
  );
});

test('a non-unmerged stash error mentioning an unmerged filename stays a hard failure', () => {
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: 'UU conflict.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return {
          ok: false,
          status: 1,
          stdout: '',
          stderr: 'fatal: cannot open unmerged.txt: Permission denied',
        };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.hardStashFailure, true);
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackCopiedTo, null);
  assert.equal(verdict.mutated, false);
});

test('an unmerged index entry preserves its working-tree conflict file', () => {
  let copied: string | null = null;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: 'UU conflict.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return {
          ok: false,
          status: 1,
          stdout: 'conflict.txt: needs merge\n',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
    copyPath: (_from, to) => {
      copied = to;
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.notEqual(copied, null);
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackAllPreserved, true);
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackCopiedFiles.length, 1);
});

test('retains a partial unmerged fallback copy and blocks removal', () => {
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: 'UU conflict.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return {
          ok: false,
          status: 1,
          stdout: 'conflict.txt: needs merge\n',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv);
    },
    copyPath: () => {
      throw new Error('copy interrupted after partial write');
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(
    verdict.plan.stashes[0]?.unmergedFallbackCopiedTo,
    resolve('/tmp/preserve/unmerged-Lg'),
  );
  assert.deepEqual(verdict.plan.stashes[0]?.unmergedFallbackCopiedFiles, [
    resolve('/tmp/preserve/unmerged-Lg/conflict.txt'),
  ]);
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackAllPreserved, false);
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.plan.removal, null);
  assert.match(verdict.result, /step 3 preservation/);
});

test('unmerged initialized-submodule fallback uses the parent worktree as symlink root', () => {
  const sourceRoots: Array<string | undefined> = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status' && argv.includes('--porcelain=v1')) {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? ' M submodule\n'
              : cwd === resolve('/repo/linked/submodule')
                ? '?? conflict.txt\n'
                : '',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'stash' &&
        argv[1] === 'push'
      ) {
        return {
          ok: false,
          status: 1,
          stdout: 'conflict.txt: needs merge\n',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (_from, _to, sourceRoot) => sourceRoots.push(sourceRoot),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(sourceRoots, [
    resolve('/repo/linked'),
    resolve('/repo/linked'),
  ]);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('an unmerged fallback refuses staged index contents it cannot copy', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: 'MM conflict.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'push') {
        return {
          ok: false,
          status: 1,
          stdout: 'conflict.txt: needs merge\n',
          stderr: '',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackAllPreserved, false);
  assert.equal(verdict.plan.stashes[0]?.unmergedFallbackCopiedTo, null);
  assert.equal(removeCalled, false);
  assert.equal(verdict.mutated, false);
});

test('copies an initialized submodule admin dir for pre-existing stashes or local-only refs', () => {
  const copied: string[] = [];
  let queriedAllSubmoduleRefs = false;
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'for-each-ref'
      ) {
        queriedAllSubmoduleRefs = argv.includes('refs');
        return {
          ok: true,
          status: 0,
          stdout: 'refs/bisect/private-ref\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'stash' &&
        argv[1] === 'list'
      ) {
        return {
          ok: true,
          status: 0,
          stdout: 'stash@{0}: On main: pre-existing\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'rev-list' &&
        argv.includes('--not')
      ) {
        return { ok: true, status: 0, stdout: 'local-only-sha\n', stderr: '' };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'rev-parse' &&
        argv.includes('--absolute-git-dir')
      ) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/linked/.git/modules/submodule')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (_from, to) => copied.push(to),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(
    verdict.plan.submoduleAdminCopies.length,
    2,
    'pre-existing submodule admin data must be copied before removal',
  );
  assert.equal(
    queriedAllSubmoduleRefs,
    true,
    'submodule preservation must inspect every disposable ref namespace',
  );
  assert.equal(verdict.plan.submoduleAdminCopies[0]?.path, 'submodule');
  assert.equal(verdict.plan.submoduleAdminCopies[0]?.copiedTo !== null, true);
  assert.equal(copied.length, 2);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('does not treat initialized submodule remote-tracking refs as local-only', () => {
  let refQuery: string[] = [];
  let copied = false;
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'for-each-ref'
      ) {
        refQuery = argv;
        return {
          ok: true,
          status: 0,
          stdout: 'refs/remotes/origin/main\n',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: () => {
      copied = true;
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(refQuery.includes('--exclude=refs/remotes/**'), true);
  assert.equal(verdict.plan.submoduleAdminCopies.length, 0);
  assert.equal(copied, false);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('copies linked worktree admin data for top-level local refs', () => {
  const copied: Array<{ from: string; to: string }> = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (cwd === resolve('/repo/linked') && argv[0] === 'for-each-ref') {
        return {
          ok: true,
          status: 0,
          stdout: 'refs/worktree/private-ref\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked') &&
        argv[0] === 'rev-list' &&
        argv.includes('--not')
      ) {
        return { ok: true, status: 0, stdout: 'local-only-sha\n', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (from, to) => copied.push({ from, to }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(verdict.plan.worktreeAdminCopy, {
    copiedTo: resolve('/tmp/preserve/worktree-gitdir'),
    plannedTo: resolve('/tmp/preserve/worktree-gitdir'),
    destinationFingerprint: 'test-fingerprint',
  });
  assert.deepEqual(copied, [
    {
      from: resolve('/repo/primary/.git/worktrees/linked'),
      to: resolve('/tmp/preserve/worktree-gitdir'),
    },
    {
      from: resolve('/repo/primary/.git/worktrees/linked'),
      to: resolve('/tmp/preserve/worktree-gitdir'),
    },
  ]);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('retains a partial top-level worktree admin copy and blocks removal', () => {
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (cwd === resolve('/repo/linked') && argv[0] === 'for-each-ref') {
        return {
          ok: true,
          status: 0,
          stdout: 'refs/worktree/private-ref\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked') &&
        argv[0] === 'rev-list' &&
        argv.includes('--not')
      ) {
        return { ok: true, status: 0, stdout: 'local-only-sha\n', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: () => {
      throw new Error('copy interrupted');
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(verdict.plan.worktreeAdminCopy, {
    copiedTo: resolve('/tmp/preserve/worktree-gitdir'),
    plannedTo: resolve('/tmp/preserve/worktree-gitdir'),
    destinationFingerprint: null,
  });
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.plan.removal, null);
  assert.match(verdict.result, /preservation could not be fully verified/);
});

test('copies linked worktree admin data for top-level private bisect refs', () => {
  const copied: Array<{ from: string; to: string }> = [];
  let queriedBisectRefs = false;
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (cwd === resolve('/repo/linked') && argv[0] === 'for-each-ref') {
        queriedBisectRefs = argv.includes('refs/bisect');
        return {
          ok: true,
          status: 0,
          stdout: 'refs/bisect/private-ref\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked') &&
        argv[0] === 'rev-list' &&
        argv.includes('--not')
      ) {
        return { ok: true, status: 0, stdout: 'local-only-sha\n', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (from, to) => copied.push({ from, to }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(queriedBisectRefs, true);
  assert.notEqual(verdict.plan.worktreeAdminCopy, null);
  assert.deepEqual(copied, [
    {
      from: resolve('/repo/primary/.git/worktrees/linked'),
      to: resolve('/tmp/preserve/worktree-gitdir'),
    },
    {
      from: resolve('/repo/primary/.git/worktrees/linked'),
      to: resolve('/tmp/preserve/worktree-gitdir'),
    },
  ]);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('does not copy linked worktree admin data for shared refs alone', () => {
  let copied = false;
  let queriedWorktreeRefs = false;
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (cwd === resolve('/repo/linked') && argv[0] === 'for-each-ref') {
        queriedWorktreeRefs = argv.includes('refs/worktree');
        return {
          ok: true,
          status: 0,
          stdout: '',
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: () => {
      copied = true;
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(queriedWorktreeRefs, true);
  assert.equal(verdict.plan.worktreeAdminCopy, null);
  assert.equal(copied, false);
  assert.equal(verdict.plan.removal?.ran, true);
});

test('copies linked worktree admin data for an interrupted operation without local-only commits', () => {
  const copied: Array<{ from: string; to: string }> = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (
        cwd === resolve('/repo/linked') &&
        argv[0] === 'rev-parse' &&
        argv.includes('-q') &&
        argv.includes('MERGE_HEAD')
      ) {
        return { ok: true, status: 0, stdout: 'merge-head\n', stderr: '' };
      }
      if (cwd === resolve('/repo/linked') && argv[0] === 'for-each-ref') {
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (from, to) => copied.push({ from, to }),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.deepEqual(verdict.plan.worktreeAdminCopy, {
    copiedTo: resolve('/tmp/preserve/worktree-gitdir'),
    plannedTo: resolve('/tmp/preserve/worktree-gitdir'),
    destinationFingerprint: 'test-fingerprint',
  });
  assert.deepEqual(copied, [
    {
      from: resolve('/repo/primary/.git/worktrees/linked'),
      to: resolve('/tmp/preserve/worktree-gitdir'),
    },
  ]);
});

test('dry-run plans an initialized submodule admin export without copying it', () => {
  const copied: string[] = [];
  const deps = fakeDeps({
    pathExists: (path) => path !== resolve('/tmp/preserve'),
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n'
              : '',
          stderr: '',
        };
      }
      if (argv[0] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked/submodule')
              ? ' M changed.txt\n'
              : ' M submodule\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'rev-parse' &&
        argv.includes('--absolute-git-dir')
      ) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/linked/.git/modules/submodule')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (_from, to) => copied.push(to),
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: false, preserveDir: resolve('/tmp/preserve') }),
    deps,
  );
  assert.deepEqual(copied, []);
  assert.deepEqual(verdict.plan.submoduleAdminCopies, [
    {
      path: 'submodule',
      copiedTo: null,
      plannedTo: resolve('/tmp/preserve/submodule-gitdir/c3VibW9kdWxl'),
      destinationFingerprint: null,
      copyFailed: false,
    },
  ]);
  assert.equal(verdict.plan.removal?.ran, false);
});

test('retains a partial initialized-submodule admin copy and blocks removal', () => {
  const copied: string[] = [];
  const deps = fakeDeps({
    runGit: (argv, cwd) => {
      if (argv[0] === 'submodule' && argv[1] === 'status') {
        return {
          ok: true,
          status: 0,
          stdout:
            cwd === resolve('/repo/linked')
              ? ' abc123def456abc123def456abc123def456abcd submodule (heads/main)\n'
              : '',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'for-each-ref'
      ) {
        return {
          ok: true,
          status: 0,
          stdout: 'refs/tags/private-tag\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'stash' &&
        argv[1] === 'list'
      ) {
        return {
          ok: true,
          status: 0,
          stdout: 'stash@{0}: On main: pre-existing\n',
          stderr: '',
        };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'rev-list' &&
        argv.includes('--not')
      ) {
        return { ok: true, status: 0, stdout: 'local-only-sha\n', stderr: '' };
      }
      if (
        cwd === resolve('/repo/linked/submodule') &&
        argv[0] === 'rev-parse' &&
        argv.includes('--absolute-git-dir')
      ) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/linked/.git/modules/submodule')}\n`,
          stderr: '',
        };
      }
      return cleanRepoRunGit(argv, cwd);
    },
    copyPath: (_from, to) => {
      copied.push(to);
      throw new Error('copy interrupted after partial write');
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  const entry = verdict.plan.submoduleAdminCopies[0];
  assert.equal(
    entry?.copiedTo,
    resolve('/tmp/preserve/submodule-gitdir/c3VibW9kdWxl'),
  );
  assert.equal(entry?.copyFailed, true);
  assert.deepEqual(copied, [
    resolve('/tmp/preserve/submodule-gitdir/c3VibW9kdWxl'),
  ]);
  assert.equal(verdict.plan.removal, null);
  assert.equal(verdict.mutated, true);
});

test('a failed `git log @{u}..HEAD` (or HEAD) probe blocks removal instead of reading as no unpushed commits (Copilot/Codex review finding)', () => {
  let removeCalled = false;
  const deps = fakeDeps({
    runGit: (argv) => {
      if (argv[0] === 'rev-parse' && argv[1] === '--abbrev-ref') {
        return { ok: true, status: 0, stdout: 'origin/main\n', stderr: '' };
      }
      if (argv[0] === 'rev-parse' && argv[1] === 'HEAD') {
        return { ok: true, status: 0, stdout: 'headsha\n', stderr: '' };
      }
      if (argv[0] === 'log') {
        return {
          ok: false,
          status: 128,
          stdout: '',
          stderr: 'fatal: bad object',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalled = true;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.backupRefs[0]?.unpushedQueryFailed, true);
  assert.equal(removeCalled, false);
  assert.equal(verdict.mutated, false);
});

test('a failed `git worktree list` stops before any mutation instead of reading as an empty list (Copilot review finding)', () => {
  const deps = fakeDeps({ listWorktreeRecords: () => null });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'worktree-list-failed');
  assert.equal(verdict.mutated, false);
});

test('an empty `git worktree list` stops before any mutation', () => {
  const deps = fakeDeps({ listWorktreeRecords: () => [] });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.step1.outcome, 'worktree-list-failed');
  assert.equal(verdict.mutated, false);
});

// ---------------------------------------------------------------------------
// Real sandboxed git end-to-end tests -- spawns the compiled CLI so
// argument threading, the real `resume-claim-routing.mjs` composition, and
// real git stash/ref/removal semantics are all exercised together, mirroring
// tests/resume-claim-routing.test.mts's own `--worktree end-to-end` sandbox
// technique (a disposable standalone sandbox repo, `gh` stubbed via
// stubExecutable, spawning the real compiled CLI).
// ---------------------------------------------------------------------------

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'idd-test',
  GIT_AUTHOR_EMAIL: 'idd-test@example.com',
  GIT_COMMITTER_NAME: 'idd-test',
  GIT_COMMITTER_EMAIL: 'idd-test@example.com',
};

/** Stub `gh` so `resume-claim-routing.mjs` (spawned by the helper under
 * test) reports a stale `claimed-by claim-x` on `branch` for `issueNumber`,
 * without ever touching the network. Mirrors
 * `tests/resume-claim-routing.test.mts`'s own `trustedLadderFixture`. */
function stubGhForStaleClaim(options: {
  issueNumber: number;
  branch: string;
  claimId: string;
  createdAt: string;
}): () => void {
  const commentJson = JSON.stringify({
    id: 1,
    node_id: 'IC_1',
    body: `<!-- claimed-by: agent-x ${options.claimId} supersedes: none ${options.createdAt} branch: ${options.branch} -->`,
    created_at: options.createdAt,
    updated_at: options.createdAt,
    user: { login: 'maintainer' },
  });
  return stubExecutable(
    'gh',
    `const args = process.argv.slice(2);
const commentJson = ${JSON.stringify(commentJson)};
if (args[0] === 'api' && args[1] === 'user') {
  process.stdout.write('viewer-login\\n');
  process.exit(0);
}
if (args[0] === 'repo' && args[1] === 'view') {
  if (args.join(' ') !== 'repo view --json owner,name') {
    process.stderr.write('unexpected repo view argv: ' + args.join(' ') + '\\n');
    process.exit(1);
  }
  process.stdout.write(JSON.stringify({ owner: { login: 'o' }, name: 'r' }) + '\\n');
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'graphql' && args.some((a) => /nodes\\(ids/.test(a))) {
  const ids = args.filter((a) => /^ids\\[\\]=/.test(a)).map((a) => a.slice('ids[]='.length));
  process.stdout.write(JSON.stringify({ data: { nodes: ids.map((id) => ({ id, lastEditedAt: null })) } }));
  process.exit(0);
}
if (args[0] === 'api' && args[1] === 'graphql' && args.some((a) => String(a).includes('databaseId'))) {
  process.stdout.write(JSON.stringify({
    data: {
      repository: {
        issue: {
          comments: {
            nodes: [
              {
                id: 'IC_1',
                databaseId: 1,
                body: "<!-- claimed-by: agent-x " + ${JSON.stringify(options.claimId)} + " supersedes: none " + ${JSON.stringify(options.createdAt)} + " branch: " + ${JSON.stringify(options.branch)} + " -->",
                createdAt: ${JSON.stringify(options.createdAt)},
                updatedAt: ${JSON.stringify(options.createdAt)},
                lastEditedAt: null,
                author: { login: 'maintainer', __typename: 'User' },
              },
            ],
            pageInfo: { hasNextPage: false, endCursor: null },
          },
        },
        pullRequest: null,
      },
    },
  }));
  process.exit(0);
}
if (args[0] === 'api' && args.some((a) => a.includes('/issues/${options.issueNumber}/comments'))) {
  process.stdout.write(commentJson + '\\n');
  process.exit(0);
}
if (args[0] === 'api' && args.some((a) => a.endsWith('/issues/${options.issueNumber}'))) {
  process.stdout.write(JSON.stringify({ number: ${options.issueNumber}, title: 'lwr sandbox', state: 'open', html_url: 'https://github.com/o/r/issues/${options.issueNumber}' }));
  process.exit(0);
}
process.stderr.write('unexpected gh call: ' + JSON.stringify(args) + '\\n');
process.exit(1);
`,
  );
}

interface Sandbox {
  root: string;
  primary: string;
  remote: string;
  linked: string;
  policyPath: string;
  cleanup: () => void;
}

/** Build a disposable sandbox: a bare `remote`, a `primary` clone on `main`,
 * and a `linked` worktree checked out on `branch` -- with an upstream set
 * for both, so "no upstream" never falsely marks every commit unpushed
 * (a real remote is required for the clean-worktree scenario to correctly
 * report zero unpushed commits). */
function buildSandbox(branch: string): Sandbox {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-sandbox-'));
  const primary = join(root, 'primary');
  const remote = join(root, 'remote.git');
  const linked = join(root, 'linked');
  mkdirSync(primary, { recursive: true });
  execFileSync('git', ['init', '--quiet', '--bare', '-b', 'main', remote]);
  execFileSync('git', ['init', '--quiet', '-b', 'main'], {
    cwd: primary,
    stdio: 'ignore',
  });
  execFileSync(
    'git',
    [
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '--allow-empty',
      '-m',
      'root',
    ],
    { cwd: primary, stdio: 'ignore', env: GIT_ENV },
  );
  execFileSync('git', ['remote', 'add', 'origin', remote], {
    cwd: primary,
    stdio: 'ignore',
  });
  execFileSync('git', ['push', '--quiet', '-u', 'origin', 'main'], {
    cwd: primary,
    stdio: 'ignore',
    env: GIT_ENV,
  });
  execFileSync('git', ['worktree', 'add', '-b', branch, linked], {
    cwd: primary,
    stdio: 'ignore',
  });
  execFileSync('git', ['push', '--quiet', '-u', 'origin', branch], {
    cwd: linked,
    stdio: 'ignore',
    env: GIT_ENV,
  });
  const policyPath = join(root, 'policy.json');
  writeFileSync(
    policyPath,
    JSON.stringify({ trustedMarkerActors: ['maintainer'] }),
  );
  return {
    root,
    primary,
    remote,
    linked,
    policyPath,
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function snapshotDirectoryTree(root: string): string {
  const entries: string[] = [];
  const visit = (directory: string, relativeDirectory: string): void => {
    const children = readdirSync(directory, { withFileTypes: true }).sort(
      (left, right) => left.name.localeCompare(right.name),
    );
    for (const child of children) {
      const path = join(directory, child.name);
      const relativePath = join(relativeDirectory, child.name);
      const stats = lstatSync(path);
      const entry: Record<string, string | number> = {
        path: relativePath,
        mode: stats.mode & 0o7777,
      };
      if (child.isDirectory()) {
        entry.type = 'directory';
        entries.push(JSON.stringify(entry));
        visit(path, relativePath);
      } else if (child.isSymbolicLink()) {
        entry.type = 'symlink';
        entry.target = readlinkSync(path);
        entries.push(JSON.stringify(entry));
      } else {
        entry.type = 'file';
        entry.contents = readFileSync(path).toString('base64');
        entries.push(JSON.stringify(entry));
      }
    }
  };
  visit(root, '');
  return entries.sort().join('\n');
}

function runCli(
  sandbox: Sandbox,
  issueNumber: number,
  extraArgs: string[],
  extraEnv: Record<string, string> = {},
  /** Skip the lock and token preparation, which writes into the admin
   * directory: for a run that must see that directory as the caller left it. */
  prepared = false,
): SpawnSyncReturns<string> {
  if (!prepared) {
    prepareClaimLock(sandbox, issueNumber);
  }
  return spawnRecoveryCli(sandbox, issueNumber, extraArgs, extraEnv);
}

function prepareClaimLock(sandbox: Sandbox, issueNumber: number): void {
  execFileSync(
    process.execPath,
    [
      join(REPO_ROOT, 'scripts/claim-lock.mjs'),
      '--acquire',
      '--worktree',
      sandbox.linked,
      '--agent-id',
      'agent-x',
      '--claim-id',
      `claim-${issueNumber}`,
    ],
    { cwd: sandbox.primary, encoding: 'utf8' },
  );
  recordGeneratedClaimTokens(sandbox.linked, {
    agentId: 'agent-x',
    claimId: `claim-${issueNumber}`,
    nonce: `nonce-${issueNumber}`,
  });
}

function spawnRecoveryCli(
  sandbox: Sandbox,
  issueNumber: number,
  extraArgs: string[],
  extraEnv: Record<string, string>,
): SpawnSyncReturns<string> {
  return spawnSync(
    process.execPath,
    [
      join(REPO_ROOT, 'scripts/local-worktree-recovery.mjs'),
      '--issue',
      String(issueNumber),
      '--worktree',
      sandbox.linked,
      '--owner',
      'o',
      '--repo',
      'r',
      '--policy',
      sandbox.policyPath,
      ...(extraArgs.includes('--apply')
        ? []
        : ['--now', '2026-09-25T01:00:00Z']),
      ...extraArgs,
    ],
    {
      cwd: sandbox.primary,
      encoding: 'utf8',
      env: {
        ...process.env,
        ...extraEnv,
        GIT_AUTHOR_NAME: GIT_ENV.GIT_AUTHOR_NAME,
        GIT_AUTHOR_EMAIL: GIT_ENV.GIT_AUTHOR_EMAIL,
        GIT_COMMITTER_NAME: GIT_ENV.GIT_COMMITTER_NAME,
        GIT_COMMITTER_EMAIL: GIT_ENV.GIT_COMMITTER_EMAIL,
      },
    },
  );
}

test('sandbox: clean worktree, no changes -- no stash, no backup ref, removal proceeds under --apply', () => {
  const sandbox = buildSandbox('issue/101-task');
  const restoreGh = stubGhForStaleClaim({
    issueNumber: 101,
    branch: 'issue/101-task',
    claimId: 'claim-101',
    createdAt: '2026-09-24T00:00:00Z',
  });
  try {
    const result = runCli(sandbox, 101, [
      '--apply',
      '--operator-confirmed-no-live-session',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.step1.outcome, 'blocked-stale');
    assert.equal(output.plan.stashes[0].hasChanges, false);
    assert.equal(output.plan.stashes[0].stashed, false);
    assert.equal(output.plan.backupRefs[0].hasUnpushed, false);
    assert.equal(output.plan.backupRefs[0].written, false);
    assert.equal(output.plan.removal.ran, true);
    assert.equal(output.mutated, true);
    const worktreeList = execFileSync(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd: sandbox.primary, encoding: 'utf8' },
    );
    assert.ok(!gitPath(worktreeList).includes(gitPath(sandbox.linked)));
  } finally {
    restoreGh();
    sandbox.cleanup();
  }
});

test('sandbox: removing the selected worktree leaves unrelated prunable admin data unchanged', () => {
  const sandbox = buildSandbox('issue/104-task');
  const unrelated = join(sandbox.root, 'unrelated');
  execFileSync(
    'git',
    ['worktree', 'add', '-b', 'issue/104-unrelated', unrelated],
    {
      cwd: sandbox.primary,
      stdio: 'ignore',
    },
  );
  const unrelatedAdminDir = execFileSync(
    'git',
    ['rev-parse', '--absolute-git-dir'],
    { cwd: unrelated, encoding: 'utf8' },
  ).trim();
  rmSync(unrelated, { recursive: true, force: true });
  const adminSnapshotBefore = snapshotDirectoryTree(unrelatedAdminDir);
  const restoreGh = stubGhForStaleClaim({
    issueNumber: 104,
    branch: 'issue/104-task',
    claimId: 'claim-104',
    createdAt: '2026-09-24T00:00:00Z',
  });
  try {
    const staleRecordsBefore = execFileSync(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd: sandbox.primary, encoding: 'utf8' },
    );
    assert.match(
      staleRecordsBefore,
      /branch refs\/heads\/issue\/104-unrelated/,
    );
    assert.match(staleRecordsBefore, /prunable/);

    const result = runCli(sandbox, 104, [
      '--apply',
      '--operator-confirmed-no-live-session',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.plan.removal.ran, true);

    const worktreeListAfter = execFileSync(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd: sandbox.primary, encoding: 'utf8' },
    );
    assert.ok(!gitPath(worktreeListAfter).includes(gitPath(sandbox.linked)));
    assert.match(worktreeListAfter, /branch refs\/heads\/issue\/104-unrelated/);
    assert.match(worktreeListAfter, /prunable/);
    assert.equal(snapshotDirectoryTree(unrelatedAdminDir), adminSnapshotBefore);
  } finally {
    restoreGh();
    sandbox.cleanup();
  }
});

test('sandbox: uncommitted tracked + untracked changes -- stashed with the idd-lwr <claim-id> tag', () => {
  const sandbox = buildSandbox('issue/102-task');
  writeFileSync(join(sandbox.linked, 'tracked.txt'), 'baseline\n');
  execFileSync('git', ['add', 'tracked.txt'], { cwd: sandbox.linked });
  execFileSync(
    'git',
    [
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'tracked baseline',
    ],
    { cwd: sandbox.linked, env: GIT_ENV },
  );
  execFileSync('git', ['push', '--quiet'], {
    cwd: sandbox.linked,
    env: GIT_ENV,
  });
  writeFileSync(join(sandbox.linked, 'tracked.txt'), 'modified\n');
  writeFileSync(join(sandbox.linked, 'untracked.txt'), 'new\n');
  const restoreGh = stubGhForStaleClaim({
    issueNumber: 102,
    branch: 'issue/102-task',
    claimId: 'claim-102',
    createdAt: '2026-09-24T00:00:00Z',
  });
  try {
    const result = runCli(sandbox, 102, [
      '--apply',
      '--operator-confirmed-no-live-session',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.plan.stashes[0].hasChanges, true);
    assert.equal(output.plan.stashes[0].stashed, true);
    assert.equal(output.plan.stashes[0].tag, 'idd-lwr claim-102');
    assert.equal(
      output.plan.stashes[0].verifiedCount,
      output.plan.stashes[0].baselineCount + 1,
    );
    const stashList = execFileSync('git', ['stash', 'list'], {
      cwd: sandbox.primary,
      encoding: 'utf8',
    });
    assert.match(stashList, /idd-lwr claim-102/);
  } finally {
    restoreGh();
    sandbox.cleanup();
  }
});

test('sandbox: unpushed commits -- refs/idd-lwr/<branch> resolves to the recorded tip', () => {
  const sandbox = buildSandbox('issue/103-task');
  writeFileSync(join(sandbox.linked, 'unpushed.txt'), 'x\n');
  execFileSync('git', ['add', 'unpushed.txt'], { cwd: sandbox.linked });
  execFileSync(
    'git',
    [
      '-c',
      'commit.gpgsign=false',
      'commit',
      '--quiet',
      '-m',
      'unpushed change',
    ],
    { cwd: sandbox.linked, env: GIT_ENV },
  );
  const tipSha = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: sandbox.linked,
    encoding: 'utf8',
  }).trim();
  const restoreGh = stubGhForStaleClaim({
    issueNumber: 103,
    branch: 'issue/103-task',
    claimId: 'claim-103',
    createdAt: '2026-09-24T00:00:00Z',
  });
  try {
    const result = runCli(sandbox, 103, [
      '--apply',
      '--operator-confirmed-no-live-session',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.plan.backupRefs[0].hasUnpushed, true);
    assert.equal(output.plan.backupRefs[0].tipSha, tipSha);
    assert.equal(output.plan.backupRefs[0].localRefsSnapshot, '');
    assert.equal(output.plan.backupRefs[0].written, true);
    assert.equal(output.plan.backupRefs[0].verifiedOid, tipSha);
    const resolved = execFileSync(
      'git',
      ['rev-parse', 'refs/idd-lwr/issue/103-task'],
      { cwd: sandbox.primary, encoding: 'utf8' },
    ).trim();
    assert.equal(resolved, tipSha);
  } finally {
    restoreGh();
    sandbox.cleanup();
  }
});

test('sandbox: refusal without --operator-confirmed-no-live-session never mutates', () => {
  const sandbox = buildSandbox('issue/104-task');
  writeFileSync(join(sandbox.linked, 'untracked.txt'), 'new\n');
  const restoreGh = stubGhForStaleClaim({
    issueNumber: 104,
    branch: 'issue/104-task',
    claimId: 'claim-104',
    createdAt: '2026-09-24T00:00:00Z',
  });
  try {
    const result = runCli(sandbox, 104, ['--apply']);
    assert.equal(result.status, 1, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.mutated, false);
    assert.match(output.result, /operator-confirmed-no-live-session/);
    const worktreeList = execFileSync(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd: sandbox.primary, encoding: 'utf8' },
    );
    assert.ok(gitPath(worktreeList).includes(gitPath(sandbox.linked)));
    const stashList = execFileSync('git', ['stash', 'list'], {
      cwd: sandbox.linked,
      encoding: 'utf8',
    });
    assert.equal(stashList.trim(), '');
  } finally {
    restoreGh();
    sandbox.cleanup();
  }
});

test('sandbox: default (no --apply) never mutates even with the operator flag', () => {
  const sandbox = buildSandbox('issue/105-task');
  writeFileSync(join(sandbox.linked, 'untracked.txt'), 'new\n');
  const restoreGh = stubGhForStaleClaim({
    issueNumber: 105,
    branch: 'issue/105-task',
    claimId: 'claim-105',
    createdAt: '2026-09-24T00:00:00Z',
  });
  try {
    const result = runCli(sandbox, 105, [
      '--operator-confirmed-no-live-session',
    ]);
    assert.equal(result.status, 0, result.stderr);
    const output = JSON.parse(result.stdout);
    assert.equal(output.mode, 'dry-run');
    assert.equal(output.mutated, false);
    assert.equal(output.plan.stashes[0].hasChanges, true);
    assert.equal(output.plan.stashes[0].stashed, false);
    const worktreeList = execFileSync(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd: sandbox.primary, encoding: 'utf8' },
    );
    assert.ok(gitPath(worktreeList).includes(gitPath(sandbox.linked)));
  } finally {
    restoreGh();
    sandbox.cleanup();
  }
});

// Birth-time rule for the recovery identity comparison (kurone-kito/idd-skill
// #3900). The seam rows replace the worktree or admin directory identity on
// the two reads that step 4 takes, one directory at a time. The production
// cases run the real reader in a recovery child process whose preload wraps
// fs.statSync for the two directories; the preload is active only in that
// process, never in the test process or in the claim-lock preflight.

type RecoveryIdentity = {
  dev: string;
  ino: string;
  birthtimeNs?: string | null;
  ctimeNs?: string | null;
};

const SEAM_WORKTREE = resolve('/repo/linked');
const SEAM_ADMIN = resolve('/repo/primary/.git/worktrees/linked');
const SEAM_UNCHANGED: RecoveryIdentity = { dev: '9', ino: '9' };

function seamReplacementRun(
  varied: 'worktree' | 'admin',
  first: RecoveryIdentity,
  second: RecoveryIdentity,
) {
  let phase: 'before' | 'after' = 'before';
  let removeCalls = 0;
  const deps = fakeDeps({
    checkLock: () => ({ path: resolve('/x'), present: false }),
    confirmBlock: () => ({
      ok: true,
      routing: {
        state: 'local_worktree_occupied',
        reason: 'released-claim-local-worktree-occupied',
        active_claim: null,
        evidence: {
          released_claim: { claim_id: null, branch: 'issue/1-task' },
          local_worktree: {
            status: 'occupied',
            paths: [SEAM_WORKTREE],
            reason: null,
          },
        },
      },
      error: null,
    }),
    acquireCloneLock: () => {
      phase = 'after';
      return { path: resolve('/repo/.idd-clone.lock'), token: 'tok' };
    },
    readDirectoryIdentity: (path) => {
      const which =
        path === SEAM_WORKTREE
          ? 'worktree'
          : path === SEAM_ADMIN
            ? 'admin'
            : null;
      if (which !== varied) return SEAM_UNCHANGED;
      return phase === 'before' ? first : second;
    },
    runGit: (argv) => {
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        removeCalls += 1;
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  return { verdict, removeCalls };
}

const SEAM_ROWS: Array<{
  title: string;
  first: RecoveryIdentity;
  second: RecoveryIdentity;
  expected: 'accepted' | 'refused';
}> = [
  {
    title: 'git-admin identity rule (row a): a later birth time is refused',
    first: { dev: '1', ino: '100', birthtimeNs: '1000', ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'refused',
  },
  {
    title: 'git-admin identity rule (row a): an earlier birth time is refused',
    first: { dev: '1', ino: '100', birthtimeNs: '1000', ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '500', ctimeNs: '4000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row a2): a refusal holds when the change time is unchanged',
    first: { dev: '1', ino: '100', birthtimeNs: '1000', ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '2000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row b): an unchanged birth time with a moved change time is accepted',
    first: { dev: '1', ino: '100', birthtimeNs: '1000', ctimeNs: '1500' },
    second: { dev: '1', ino: '100', birthtimeNs: '1000', ctimeNs: '2500' },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (row c2): a birth time equal to the change time on both reads is accepted',
    first: { dev: '1', ino: '100', birthtimeNs: '2000', ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '5000', ctimeNs: '5000' },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (row d): a first read with birth equal to change is refused against a differing second read',
    first: { dev: '1', ino: '100', birthtimeNs: '2000', ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row d-prime): a second read with birth equal to change is refused against a differing first read',
    first: { dev: '1', ino: '100', birthtimeNs: '1000', ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '3000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row f): equal usable birth times with a different inode are refused',
    first: { dev: '1', ino: '100', birthtimeNs: '1000', ctimeNs: '2000' },
    second: { dev: '1', ino: '101', birthtimeNs: '1000', ctimeNs: '3000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row g): an unusable zero birth time with a different inode is refused',
    first: { dev: '1', ino: '100', birthtimeNs: '0', ctimeNs: '2000' },
    second: { dev: '1', ino: '101', birthtimeNs: '1000', ctimeNs: '3000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row g): unusable birth times equal to change times with a different device are refused',
    first: { dev: '1', ino: '100', birthtimeNs: '2000', ctimeNs: '2000' },
    second: { dev: '2', ino: '100', birthtimeNs: '5000', ctimeNs: '5000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row c1, absent field): a zero birth time written as an absent field is accepted',
    first: { dev: '1', ino: '100', ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (row c1, null field): a zero birth time written as null is accepted',
    first: { dev: '1', ino: '100', birthtimeNs: null, ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (row c1, "0" field): a zero birth time written as "0" is accepted',
    first: { dev: '1', ino: '100', birthtimeNs: '0', ctimeNs: '2000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (row g, absent field): a zero birth time written as an absent field with a different inode is refused',
    first: { dev: '1', ino: '100', ctimeNs: '2000' },
    second: { dev: '1', ino: '101', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row g, null field): a zero birth time written as null with a different inode is refused',
    first: { dev: '1', ino: '100', birthtimeNs: null, ctimeNs: '2000' },
    second: { dev: '1', ino: '101', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (row g, "0" field): a zero birth time written as "0" with a different inode is refused',
    first: { dev: '1', ino: '100', birthtimeNs: '0', ctimeNs: '2000' },
    second: { dev: '1', ino: '101', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (absent change time): two different birth times with no change time, same inode, are accepted',
    first: { dev: '1', ino: '100', birthtimeNs: '1000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000' },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (null change time): two different birth times with a null change time, same inode, are accepted',
    first: { dev: '1', ino: '100', birthtimeNs: '1000', ctimeNs: null },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: null },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (absent change time): two different birth times with no change time and a different inode are refused',
    first: { dev: '1', ino: '100', birthtimeNs: '1000' },
    second: { dev: '1', ino: '101', birthtimeNs: '3000' },
    expected: 'refused',
  },
  {
    title:
      'git-admin identity rule (no change time on one read): a birth time without a change time next to a complete read is accepted',
    first: { dev: '1', ino: '100', birthtimeNs: '1000' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (fields on one read only): the same device and inode compare by dev and ino alone and are accepted',
    first: { dev: '1', ino: '100' },
    second: { dev: '1', ino: '100', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'accepted',
  },
  {
    title:
      'git-admin identity rule (fields on one read only): a different inode compares by dev and ino alone and is refused',
    first: { dev: '1', ino: '100' },
    second: { dev: '1', ino: '101', birthtimeNs: '3000', ctimeNs: '4000' },
    expected: 'refused',
  },
];

for (const row of SEAM_ROWS) {
  test(`${row.title} (readDirectoryIdentity seam, worktree and admin)`, () => {
    for (const varied of ['worktree', 'admin'] as const) {
      const { verdict, removeCalls } = seamReplacementRun(
        varied,
        row.first,
        row.second,
      );
      const label = `${varied} directory`;
      if (row.expected === 'refused') {
        assert.equal(removeCalls, 0, label);
        assert.match(
          verdict.result,
          /identity changed while waiting for the clone lock/,
          label,
        );
        assert.equal(verdict.plan.removal?.ran, false, label);
      } else {
        assert.doesNotMatch(verdict.result, /identity changed/, label);
        assert.equal(verdict.plan.removal?.ran, true, label);
      }
    }
  });
}

// The preload runs only inside the recovery child (argv[1] names the
// recovery script), counts the reads it serves per directory, and reports the
// counts at exit so each case can assert two reads per directory first.
const BIRTH_SHIM_SOURCE = `
const fs = require('node:fs');
const path = require('node:path');
if (path.basename(process.argv[1] || '') === 'local-worktree-recovery.mjs') {
  const plan = JSON.parse(process.env.IDD_LWR_SHIM_PLAN);
  const reportPath = process.env.IDD_LWR_SHIM_REPORT;
  const served = { worktree: 0, admin: 0 };
  const originalStatSync = fs.statSync;
  let pinnedWorktree = null;
  fs.statSync = function statSync(target, options) {
    const real = originalStatSync.call(fs, target, options);
    if (!options || options.bigint !== true) return real;
    const text = String(target);
    if (plan.worktree.includes(text)) {
      served.worktree += 1;
      if (pinnedWorktree === null) {
        pinnedWorktree = { birth: real.birthtimeNs, ctime: real.ctimeNs };
      }
      return {
        isDirectory: () => real.isDirectory(),
        dev: real.dev,
        ino: real.ino,
        birthtimeNs: pinnedWorktree.birth,
        ctimeNs: pinnedWorktree.ctime,
      };
    }
    if (plan.admin.includes(text)) {
      served.admin += 1;
      const reads = plan.adminReads;
      const read = reads[Math.min(served.admin, reads.length) - 1];
      return {
        isDirectory: () => real.isDirectory(),
        dev: real.dev,
        ino: real.ino,
        birthtimeNs: BigInt(read.birth),
        ctimeNs: BigInt(read.ctime),
      };
    }
    return real;
  };
  require('node:module').syncBuiltinESMExports();
  process.on('exit', () => {
    fs.writeFileSync(reportPath, JSON.stringify(served));
  });
}
`;

const PRODUCTION_BIRTH_CASES: Array<{
  title: string;
  adminReads: Array<{ birth: string; ctime: string }>;
  expected: 'accepted' | 'refused';
}> = [
  {
    title:
      'production reader, refused: a birth time that differs from its change time, then a different birth time, with the same device and inode',
    adminReads: [
      { birth: '1000', ctime: '2000' },
      { birth: '3000', ctime: '4000' },
    ],
    expected: 'refused',
  },
  {
    title:
      'production reader, mirror: a birth time equal to the change time on both reads, with the change time moved, proceeds',
    adminReads: [
      { birth: '2000', ctime: '2000' },
      { birth: '5000', ctime: '5000' },
    ],
    expected: 'accepted',
  },
  {
    title:
      'production reader, child write: the same non-zero birth time with the change time moved, proceeds',
    adminReads: [
      { birth: '1000', ctime: '2000' },
      { birth: '1000', ctime: '3000' },
    ],
    expected: 'accepted',
  },
];

for (const testCase of PRODUCTION_BIRTH_CASES) {
  test(testCase.title, () => {
    const sandbox = buildSandbox('issue/103-task');
    const restoreGh = stubGhForStaleClaim({
      issueNumber: 103,
      branch: 'issue/103-task',
      claimId: 'claim-103',
      createdAt: '2026-09-24T00:00:00Z',
    });
    try {
      const adminRaw = execFileSync(
        'git',
        ['rev-parse', '--absolute-git-dir'],
        { cwd: sandbox.linked, encoding: 'utf8' },
      ).trim();
      const shimPath = join(sandbox.root, 'lwr-birth-shim.cjs');
      const reportPath = join(sandbox.root, 'lwr-birth-report.json');
      writeFileSync(shimPath, BIRTH_SHIM_SOURCE);
      const plan = {
        worktree: [sandbox.linked, realpathSync(sandbox.linked)],
        admin: [adminRaw, realpathSync(adminRaw)],
        adminReads: testCase.adminReads,
      };
      const result = runCli(
        sandbox,
        103,
        ['--apply', '--operator-confirmed-no-live-session'],
        {
          // Quoted, so a profile path with a space stays one NODE_OPTIONS value;
          // forward slashes keep the quoted value free of backslash escapes.
          NODE_OPTIONS: [
            process.env.NODE_OPTIONS,
            `--require "${shimPath.replaceAll('\\', '/')}"`,
          ]
            .filter(Boolean)
            .join(' '),
          IDD_LWR_SHIM_PLAN: JSON.stringify(plan),
          IDD_LWR_SHIM_REPORT: reportPath,
        },
      );
      const served = JSON.parse(readFileSync(reportPath, 'utf8'));
      assert.deepEqual(served, { worktree: 2, admin: 2 });
      if (testCase.expected === 'refused') {
        assert.notEqual(result.status, 0, result.stdout);
        const output = JSON.parse(result.stdout);
        assert.match(output.result, /identity changed/);
        assert.equal(output.plan.removal?.ran, false);
      } else {
        assert.equal(result.status, 0, result.stderr);
        const output = JSON.parse(result.stdout);
        assert.doesNotMatch(output.result, /identity changed/);
        assert.equal(output.plan.removal?.ran, true);
        const worktreeList = execFileSync(
          'git',
          ['worktree', 'list', '--porcelain'],
          { cwd: sandbox.primary, encoding: 'utf8' },
        );
        assert.ok(!gitPath(worktreeList).includes(gitPath(sandbox.linked)));
      }
    } finally {
      restoreGh();
      sandbox.cleanup();
    }
  });
}

// ---------------------------------------------------------------------------
// Mechanical evidence for step 2 (#4969)
// ---------------------------------------------------------------------------

const EVIDENCE_HOUR = 60 * 60 * 1000;
const EVIDENCE_STALE_AGE_MS = 24 * EVIDENCE_HOUR;
const EVIDENCE_REPOSITORY = { owner: 'o', repo: 'r' };

function evidenceRouting(
  overrides: Partial<ConfirmBlockRouting> = {},
): ConfirmBlockRouting {
  return {
    state: 'local_worktree_occupied',
    reason: 'stale-claim-local-worktree-occupied',
    stale_age_ms: EVIDENCE_STALE_AGE_MS,
    active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
    evidence: {
      local_worktree: {
        status: 'occupied',
        paths: [resolve('/repo/linked')],
        reason: null,
      },
    },
    ...overrides,
  };
}

function evidenceOk(routing: ConfirmBlockRouting) {
  return { ok: true as const, routing, error: null };
}

function evidenceSnapshot(
  worktreeRemnant:
    | 'enabled'
    | 'class-off'
    | 'master-off'
    | 'unreadable' = 'enabled',
  quietWindow = 'PT2H',
): TrustedAutoDecideSnapshot {
  return {
    report: {
      status: 'readable',
      source: 'repository',
      ref: 'main',
      master: 'enabled',
      classes: {
        decisionIssue: 'class-off',
        runtimeQuestion: 'class-off',
        authoringChoice: 'class-off',
        worktreeRemnant,
        b1Leftover: 'class-off',
      },
      confirmationLabelName: 'status:needs-confirmation',
      maxPendingConfirmations: 10,
      maxDecisionsPerClaim: 3,
      quietWindow,
    },
    policyConfig: null,
  };
}

function evidenceRecord(
  overrides: Partial<AutoDecisionRecord> = {},
): AutoDecisionRecord {
  return {
    issue: 5200,
    from: 'body',
    class: 'worktreeRemnant',
    source: 'o/r#1',
    claim: 'claim-x',
    set: 'none',
    decision: 'dec-1',
    subject: resolve('/repo/linked'),
    locationNote: false,
    failureNote: false,
    ...overrides,
  };
}

function evidenceRead(
  overrides: Partial<
    Extract<ConfirmationIssueRead, { status: 'readable' }>
  > = {},
): ConfirmationIssueRead {
  return {
    status: 'readable',
    number: 5200,
    state: 'open',
    confirmationLabel: true,
    authoringLabel: false,
    bodyRecordCounts: true,
    bodyRecordReason: null,
    records: [evidenceRecord()],
    voidedDecisions: [],
    conflictingDecisions: [],
    notes: [],
    ...overrides,
  };
}

const EVIDENCE_REAL_PATHS = new Set([
  resolve('/repo/primary'),
  resolve('/repo/primary/.git'),
  resolve('/repo/linked'),
  resolve('/repo/primary/.git/worktrees/linked'),
]);

/** An in-memory state root for the #4957 guards. */
function virtualStateRoot(
  options: {
    privacy?: (path: string) => 'private' | 'tightenable' | 'unsafe';
    identity?: (path: string, read: number) => string | null;
    stateRoot?: string;
    dirs?: string[];
    /** Make `mkdir` of this path fail, as a read-only or full volume would. */
    mkdirFails?: string;
  } = {},
) {
  const stateRoot = options.stateRoot ?? resolve('/state');
  const dirs = new Set<string>([stateRoot, ...(options.dirs ?? [])]);
  const reads = new Map<string, number>();
  const made: string[] = [];
  const restricted = new Set<string>();
  const guards: PreserveGuardFilesystem = {
    lstat: (path) => (dirs.has(path) ? 'directory' : 'absent'),
    directoryIdentity: (path) => {
      if (!dirs.has(path)) return null;
      const read = (reads.get(path) ?? 0) + 1;
      reads.set(path, read);
      return options.identity ? options.identity(path, read) : `id:${path}`;
    },
    realpath: (path) =>
      dirs.has(path) || EVIDENCE_REAL_PATHS.has(path) ? path : null,
    stateRoot,
    now: () => new Date('2026-11-10T01:02:03Z'),
    inspectDirectoryPrivacy: (path) =>
      restricted.has(path) ? 'private' : (options.privacy?.(path) ?? 'private'),
    ensurePrivateDirectory: (path) => {
      restricted.add(path);
    },
    mkdir: (path) => {
      if (path === options.mkdirFails) {
        throw new Error('ENOSPC');
      }
      made.push(path);
      dirs.add(path);
    },
  };
  return { guards, made, dirs };
}

const EVIDENCE_DESTINATION = resolve(
  '/state/idd-skill/lwr-preserved/1-20261110T010203Z',
);

function oldEntry(overrides: Partial<WalkEntry> = {}): WalkEntry {
  return { isDirectory: false, nlink: 1, mtimeMs: 0, ctimeMs: 0, ...overrides };
}

function quietTree(
  extra: Record<string, WalkEntry & { children?: string[] }> = {},
): Record<string, WalkEntry & { children?: string[] }> {
  return {
    [resolve('/repo/linked')]: oldEntry({ isDirectory: true }) as WalkEntry & {
      children?: string[];
    },
    [resolve('/repo/primary/.git/worktrees/linked')]: oldEntry({
      isDirectory: true,
    }),
    ...extra,
  };
}

function walkPortsOf(
  tree: Record<string, WalkEntry & { children?: string[] }>,
  calls: string[] = [],
): WalkPorts {
  return {
    lstat: (path) => {
      calls.push(`lstat:${path}`);
      const entry = tree[path];
      if (entry === undefined) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      return entry;
    },
    readdir: (path) => tree[path]?.children ?? [],
  };
}

function procPortsOf(
  workDirs: Record<string, string | { code: string }> = {
    '1': resolve('/elsewhere'),
  },
  platform: NodeJS.Platform = 'linux',
): ProcPorts {
  return {
    platform,
    listPids: () => Object.keys(workDirs),
    readCwd: (pid) => {
      const value = workDirs[pid];
      if (value === undefined) {
        throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      }
      if (typeof value !== 'string') {
        throw Object.assign(new Error(value.code), { code: value.code });
      }
      return value;
    },
    ownerUid: () => 1000,
    currentUid: 1000,
    realpath: (path) => path,
  };
}

interface EvidenceFixture {
  deps: LocalWorktreeRecoveryDeps;
  /** Every stash, ref, copy, removal, or directory creation. */
  mutations: string[];
  events: string[];
  state: ReturnType<typeof virtualStateRoot>;
  ports: WorktreeRemnantEvidencePorts;
}

function evidenceFixture(
  options: {
    routing?: ConfirmBlockRouting | (() => ConfirmBlockRouting);
    deps?: Partial<LocalWorktreeRecoveryDeps>;
    ports?: Partial<WorktreeRemnantEvidencePorts>;
    state?: Parameters<typeof virtualStateRoot>[0];
    tree?: Record<string, WalkEntry & { children?: string[] }>;
    procs?: Record<string, string | { code: string }>;
    runGit?: LocalWorktreeRecoveryDeps['runGit'];
  } = {},
): EvidenceFixture {
  const mutations: string[] = [];
  const events: string[] = [];
  const state = virtualStateRoot(options.state);
  const baseGuards = state.guards;
  const guards: PreserveGuardFilesystem = {
    ...baseGuards,
    mkdir: (path, mode) => {
      mutations.push(`mkdir:${path}`);
      baseGuards.mkdir(path, mode);
    },
  };
  const routing = options.routing ?? evidenceRouting();
  const ports: WorktreeRemnantEvidencePorts = {
    readTrusted: () => evidenceSnapshot(),
    readConfirmation: () => evidenceRead(),
    walk: walkPortsOf(options.tree ?? quietTree()),
    proc: procPortsOf(options.procs),
    nowMs: () => 10 * EVIDENCE_HOUR,
    guards,
    repository: EVIDENCE_REPOSITORY,
    ...options.ports,
  };
  const inner = options.runGit ?? cleanRepoRunGit;
  const deps = fakeDeps({
    confirmBlock: () =>
      evidenceOk(typeof routing === 'function' ? routing() : routing),
    runGit: (argv, cwd) => {
      if (argv[0] === 'rev-parse' && argv.includes('--git-common-dir')) {
        return {
          ok: true,
          status: 0,
          stdout: `${resolve('/repo/primary/.git')}\n`,
          stderr: '',
        };
      }
      if (
        (argv[0] === 'stash' && argv[1] === 'push') ||
        argv[0] === 'update-ref' ||
        (argv[0] === 'worktree' && argv[1] === 'remove')
      ) {
        mutations.push(argv.slice(0, 2).join(' '));
      }
      return inner(argv, cwd);
    },
    copyPath: (from, _to) => {
      mutations.push(`copy:${from}`);
    },
    removePath: (path) => {
      mutations.push(`remove:${path}`);
    },
    acquireCloneLock: () => {
      events.push('acquire');
      return { path: resolve('/repo/.idd-clone.lock'), token: 'tok' };
    },
    releaseCloneLock: () => {
      events.push('release');
    },
    evidence: ports,
    ...options.deps,
  });
  return { deps, mutations, events, state, ports };
}

function evidenceArgs(
  overrides: Partial<Parameters<typeof runLocalWorktreeRecovery>[0]> = {},
) {
  return baseArgs({
    mechanicalEvidence: true,
    confirmation: { owner: 'o', repo: 'r', number: 5200 },
    decision: 'dec-1',
    ...overrides,
  });
}

function assertRefusedBeforeMutation(
  fixture: EvidenceFixture,
  verdict: ReturnType<typeof runLocalWorktreeRecovery>,
  pattern: RegExp,
) {
  assert.equal(verdict.ready, false, verdict.result);
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(verdict.result, pattern);
}

function condition(
  verdict: ReturnType<typeof runLocalWorktreeRecovery>,
  number: number,
) {
  const found = verdict.evidence?.conditions.find((c) => c.number === number);
  assert.ok(found !== undefined, `condition ${number}`);
  return found;
}

test('evidence: every condition holds, so steps 3 and 4 run with the durable preserve directory', () => {
  const fixture = evidenceFixture();
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.plan.removal?.ran, true, verdict.result);
  assert.equal(verdict.operatorConfirmed, false);
  assert.equal(verdict.evidence?.met, true);
  assert.equal(verdict.evidence?.basis, 'mechanical-evidence');
  assert.deepEqual(
    verdict.evidence?.conditions.map((c) => c.status),
    ['met', 'met', 'met', 'met', 'met', 'met'],
  );
  assert.equal(verdict.preserveDir, EVIDENCE_DESTINATION);
  assert.deepEqual(fixture.state.made, [
    resolve('/state/idd-skill'),
    resolve('/state/idd-skill/lwr-preserved'),
    EVIDENCE_DESTINATION,
  ]);
  assert.ok(fixture.state.dirs.has(EVIDENCE_DESTINATION));
  assert.deepEqual(verdict.evidence?.preserveDestination, {
    path: EVIDENCE_DESTINATION,
    created: true,
  });
  // The destination exists before the first preservation mutation, and the
  // removal comes last.
  assert.ok(
    fixture.mutations.indexOf(`mkdir:${EVIDENCE_DESTINATION}`) <
      fixture.mutations.indexOf('worktree remove'),
  );
  assert.match(verdict.evidence?.statement ?? '', /not an attestation/);
  assert.equal(verdict.evidence?.quietWindow, 'PT2H');
  assert.equal(verdict.evidence?.openRisks.length, 3);
  assert.deepEqual(fixture.events, ['acquire', 'release']);
});

test('evidence: a dry run before the record exists reports condition 6 unmet and mutates nothing', () => {
  const fixture = evidenceFixture({
    ports: {
      readConfirmation: () => ({ status: 'unreadable', error: 'none yet' }),
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ confirmation: null, decision: '' }),
    fixture.deps,
  );
  assert.equal(verdict.ready, true, verdict.result);
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.deepEqual(fixture.events, []);
  assert.equal(condition(verdict, 6).status, 'unmet');
  assert.match(verdict.result, /dry-run: no mutation performed; condition 6/);
  assert.equal(verdict.evidence?.met, false);
  for (const number of [1, 2, 3, 4, 5]) {
    assert.equal(
      condition(verdict, number).status,
      'met',
      `condition ${number}`,
    );
  }
  // The plan is reported, and the durable destination is planned, not made.
  assert.equal(verdict.plan.removal?.wouldRun, true);
  assert.equal(verdict.preserveDir, EVIDENCE_DESTINATION);
  assert.equal(verdict.evidence?.preserveDestination.created, false);
  assert.equal(fixture.state.made.length, 0);
});

test('evidence: a dry run with a record that does not match still reports, then an apply refuses', () => {
  const fixture = evidenceFixture({
    ports: { readConfirmation: () => evidenceRead({ records: [] }) },
  });
  const dry = runLocalWorktreeRecovery(evidenceArgs(), fixture.deps);
  assert.equal(dry.ready, true);
  assert.equal(condition(dry, 6).status, 'unmet');
  const apply = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assertRefusedBeforeMutation(fixture, apply, /condition 6/);
  assert.deepEqual(fixture.events, []);
});

test('evidence: the class not enabled, an unreadable trusted read, or a stale age below PT24H refuses', () => {
  const cases: Array<{
    name: string;
    ports?: Partial<WorktreeRemnantEvidencePorts>;
    routing?: ConfirmBlockRouting;
    pattern: RegExp;
  }> = [
    {
      name: 'class off',
      ports: { readTrusted: () => evidenceSnapshot('class-off') },
      pattern: /condition 1 \(class-enabled\).*class-off/,
    },
    {
      name: 'master off',
      ports: { readTrusted: () => evidenceSnapshot('master-off') },
      pattern: /condition 1.*master-off/,
    },
    {
      name: 'unreadable',
      ports: {
        readTrusted: () => ({
          report: {
            status: 'unreadable',
            source: 'repository',
            ref: 'main',
            master: 'unreadable',
            classes: {
              decisionIssue: 'unreadable',
              runtimeQuestion: 'unreadable',
              authoringChoice: 'unreadable',
              worktreeRemnant: 'unreadable',
              b1Leftover: 'unreadable',
            },
            error: 'no network',
          },
          policyConfig: null,
        }),
      },
      pattern: /condition 1.*no network/,
    },
    {
      name: 'read throws',
      ports: {
        readTrusted: () => {
          throw new Error('gh missing');
        },
      },
      pattern: /condition 1.*gh missing/,
    },
    {
      name: 'a stale age below the floor',
      routing: evidenceRouting({ stale_age_ms: EVIDENCE_STALE_AGE_MS - 1 }),
      pattern: /condition 1.*PT24H/,
    },
    {
      name: 'no stale age at all',
      routing: (() => {
        const routing = evidenceRouting();
        delete routing.stale_age_ms;
        return routing;
      })(),
      pattern: /condition 1.*no readable stale age/,
    },
    {
      name: 'a repository stale age of four hours',
      routing: evidenceRouting({ stale_age_ms: 4 * EVIDENCE_HOUR }),
      pattern: /condition 1/,
    },
    {
      name: 'a malformed quiet window',
      ports: { readTrusted: () => evidenceSnapshot('enabled', 'soon') },
      pattern: /condition 1.*quietWindow/,
    },
  ];
  for (const testCase of cases) {
    for (const apply of [false, true]) {
      const fixture = evidenceFixture({
        ports: testCase.ports ?? {},
        ...(testCase.routing === undefined
          ? {}
          : { routing: testCase.routing }),
      });
      const verdict = runLocalWorktreeRecovery(
        evidenceArgs({ apply }),
        fixture.deps,
      );
      assertRefusedBeforeMutation(fixture, verdict, testCase.pattern);
      assert.deepEqual(fixture.events, [], `${testCase.name}: no clone lock`);
    }
  }
});

test('evidence: a released claim needs no stale age', () => {
  const routing = evidenceRouting({
    reason: 'released-claim-local-worktree-occupied',
    active_claim: null,
    evidence: {
      local_worktree: {
        status: 'occupied',
        paths: [resolve('/repo/linked')],
        reason: null,
      },
      released_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
    },
  });
  delete routing.stale_age_ms;
  const fixture = evidenceFixture({ routing });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.plan.removal?.ran, true, verdict.result);
  assert.equal(verdict.step1.outcome, 'blocked-released');
});

test('evidence: both the evidence flag and the operator flag is a usage error, and a refusal when called directly', () => {
  assert.throws(
    () =>
      parseArgs([
        '--issue',
        '1',
        '--worktree',
        resolve('/repo/linked'),
        '--mechanical-evidence',
        '--operator-confirmed-no-live-session',
      ]),
    /never both/,
  );
  const fixture = evidenceFixture();
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    fixture.deps,
  );
  assertRefusedBeforeMutation(fixture, verdict, /never both/);
  assert.deepEqual(fixture.events, []);
});

test('evidence: --preserve-dir is a usage error and a refusal', () => {
  assert.throws(
    () =>
      parseArgs([
        '--issue',
        '1',
        '--worktree',
        resolve('/repo/linked'),
        '--mechanical-evidence',
        '--preserve-dir',
        resolve('/tmp/x'),
      ]),
    /--preserve-dir is refused with --mechanical-evidence/,
  );
  for (const apply of [false, true]) {
    const fixture = evidenceFixture();
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply, preserveDir: resolve('/tmp/x') }),
      fixture.deps,
    );
    assertRefusedBeforeMutation(fixture, verdict, /--preserve-dir is refused/);
  }
});

test('evidence: missing ports refuse before anything runs', () => {
  const fixture = evidenceFixture();
  const { evidence: _omitted, ...withoutPorts } = fixture.deps;
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    withoutPorts,
  );
  assertRefusedBeforeMutation(fixture, verdict, /ports are not available/);
  assert.deepEqual(fixture.events, []);
});

test('evidence: the flags parse, and their combinations are usage errors', () => {
  const base = ['--issue', '1', '--worktree', resolve('/repo/linked')];
  const parsed = parseArgs([
    ...base,
    '--mechanical-evidence',
    '--confirmation',
    'kurone-kito/idd-skill#5200',
    '--decision',
    'dec-1',
    '--apply',
  ]);
  assert.equal(parsed.mechanicalEvidence, true);
  assert.deepEqual(parsed.confirmation, {
    owner: 'kurone-kito',
    repo: 'idd-skill',
    number: 5200,
  });
  assert.equal(parsed.decision, 'dec-1');
  // A dry run needs neither.
  assert.equal(parseArgs([...base, '--mechanical-evidence']).apply, false);
  // The operator flag parses as before, with the new fields empty.
  const operator = parseArgs([...base, '--operator-confirmed-no-live-session']);
  assert.equal(operator.mechanicalEvidence, false);
  assert.equal(operator.confirmation, null);
  assert.equal(operator.decision, '');
  const refused: Array<[string[], RegExp]> = [
    [[...base, '--confirmation', 'a/b#1'], /need --mechanical-evidence/],
    [[...base, '--decision', 'dec-1'], /need --mechanical-evidence/],
    [
      [...base, '--mechanical-evidence', '--apply'],
      /requires --confirmation and --decision/,
    ],
    [
      [...base, '--mechanical-evidence', '--apply', '--confirmation', 'a/b#1'],
      /requires --confirmation and --decision/,
    ],
    [
      [...base, '--mechanical-evidence', '--confirmation', '5200'],
      /--confirmation must be <owner>\/<repo>#<number>/,
    ],
    [
      [
        ...base,
        '--mechanical-evidence',
        '--confirmation',
        'a/b#1',
        '--decision',
        'a b',
      ],
      /--decision takes one token/,
    ],
    [
      [...base, '--mechanical-evidence', '--decision', 'dec-1'],
      /--decision needs --confirmation/,
    ],
  ];
  for (const [argv, pattern] of refused) {
    assert.throws(() => parseArgs(argv), pattern, argv.join(' '));
  }
});

test('evidence: the primary worktree is never in scope', () => {
  const routing = evidenceRouting({
    evidence: {
      local_worktree: {
        status: 'occupied',
        paths: [resolve('/repo/primary')],
        reason: null,
      },
    },
  });
  for (const apply of [false, true]) {
    const fixture = evidenceFixture({
      routing,
      deps: {
        checkLock: () => ({
          path: resolve('/repo/primary/.git/idd-claim.lock'),
          present: true,
          holder: {
            agentId: 'agent-x',
            claimId: 'claim-x',
            acquiredAt: '2026-09-24T00:00:00Z',
          },
        }),
      },
    });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply, worktree: resolve('/repo/primary') }),
      fixture.deps,
    );
    assert.equal(verdict.primaryOrLinked, 'primary');
    assertRefusedBeforeMutation(
      fixture,
      verdict,
      /condition 2 \(linked-worktree\).*primary worktree/,
    );
    assert.equal(condition(verdict, 4).status, 'not-evaluated');
    assert.equal(condition(verdict, 5).status, 'not-evaluated');
    assert.deepEqual(fixture.events, []);
  }
  // The attestation path still reaches that plan.
  const operator = evidenceFixture({
    routing,
    deps: { evidence: undefined },
  });
  const planned = runLocalWorktreeRecovery(
    baseArgs({
      worktree: resolve('/repo/primary'),
      operatorConfirmedNoLiveSession: true,
    }),
    operator.deps,
  );
  assert.equal(planned.step1.outcome, 'blocked-stale');
  assert.equal(planned.evidence, undefined);
});

test('evidence: a primary-recovery resume is never in scope', () => {
  const preservation = JSON.stringify({
    inProgressOperation: null,
    submoduleInProgressOperations: [],
    stashes: [],
    uninitializedSubmodules: [],
    backupRefs: [],
    ignoredFilesCopied: [],
    ignoredFilesScanFailed: false,
    submoduleListFailed: false,
    submoduleAdminCopies: [],
    worktreeAdminCopy: null,
  });
  const fixture = evidenceFixture({
    routing: {
      state: 'stale',
      reason: 'stale-claim-no-local-worktree',
      stale_age_ms: EVIDENCE_STALE_AGE_MS,
      active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
      evidence: {
        local_worktree: { status: 'absent', paths: [], reason: null },
      },
    },
    deps: {
      listWorktreeRecords: () => [
        {
          path: resolve('/repo/primary'),
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
      ],
      checkLock: () => ({
        path: resolve('/repo/primary/.git/idd-claim.lock'),
        present: true,
        holder: {
          agentId: 'agent-x',
          claimId: 'claim-x',
          acquiredAt: '2026-09-24T00:00:00Z',
          primaryRecovery: {
            phase: 'primary-checkout',
            worktree: resolve('/repo/primary'),
            claimId: 'claim-x',
            branch: 'issue/1-task',
            developmentBranch: 'main',
            releasedClaim: false,
            preserveDir: null,
            preservation,
          },
        },
      }),
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true, worktree: resolve('/repo/primary') }),
    fixture.deps,
  );
  assert.equal(verdict.step1.outcome, 'blocked-primary-resume');
  assertRefusedBeforeMutation(
    fixture,
    verdict,
    /condition 2.*primary-worktree recovery/,
  );
  assert.deepEqual(fixture.events, []);
});

test('evidence: step 1 not confirming a stale or released claim, or a failing lock check, refuses', () => {
  const cases: Array<{
    name: string;
    routing?: ConfirmBlockRouting;
    deps?: Partial<LocalWorktreeRecoveryDeps>;
    outcome: string;
  }> = [
    {
      name: 'no block to recover',
      routing: {
        state: 'unclaimed',
        reason: 'no-active-claim',
        active_claim: null,
        evidence: {
          local_worktree: { status: 'absent', paths: [], reason: null },
        },
      },
      outcome: 'not-blocked',
    },
    {
      name: 'a lock held by another claim',
      deps: {
        checkLock: () => ({
          path: resolve('/repo/linked/.git/idd-claim.lock'),
          present: true,
          holder: {
            agentId: 'agent-y',
            claimId: 'claim-y',
            acquiredAt: '2026-09-24T00:00:00Z',
          },
        }),
      },
      outcome: 'lock-mismatch',
    },
    {
      name: 'a malformed lock',
      deps: {
        checkLock: () => ({
          path: resolve('/repo/linked/.git/idd-claim.lock'),
          present: true,
          malformed: true,
        }),
      },
      outcome: 'lock-malformed',
    },
    {
      name: 'an unreadable occupancy',
      routing: evidenceRouting({
        reason: 'stale-claim-local-worktree-unreadable',
      }),
      outcome: 'blocked-unreadable',
    },
    {
      name: 'a routing that failed',
      deps: {
        confirmBlock: () => ({ ok: false, routing: null, error: 'gh failed' }),
      },
      outcome: 'confirm-failed',
    },
  ];
  for (const testCase of cases) {
    const fixture = evidenceFixture({
      ...(testCase.routing === undefined ? {} : { routing: testCase.routing }),
      ...(testCase.deps === undefined ? {} : { deps: testCase.deps }),
    });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply: true }),
      fixture.deps,
    );
    assert.equal(verdict.step1.outcome, testCase.outcome, testCase.name);
    assertRefusedBeforeMutation(fixture, verdict, /./);
    assert.deepEqual(fixture.events, [], testCase.name);
  }
});

test('evidence: a legacy release has no claim ID, so only the attestation proceeds', () => {
  const routing = evidenceRouting({
    reason: 'released-claim-local-worktree-occupied',
    active_claim: null,
    evidence: {
      local_worktree: {
        status: 'occupied',
        paths: [resolve('/repo/linked')],
        reason: null,
      },
      released_claim: { claim_id: null, branch: 'issue/1-task' },
    },
  });
  const noLock = {
    path: resolve('/repo/linked/.git/idd-claim.lock'),
    present: false,
  };
  const evidence = evidenceFixture({
    routing,
    deps: { checkLock: () => noLock },
  });
  const refused = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    evidence.deps,
  );
  assertRefusedBeforeMutation(
    evidence,
    refused,
    /condition 3 \(stale-or-released-claim\).*legacy release/,
  );
  // The same inputs under the operator's attestation do proceed.
  const operator = evidenceFixture({
    routing,
    deps: { checkLock: () => noLock },
  });
  const attested = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    operator.deps,
  );
  assert.equal(attested.plan.removal?.ran, true, attested.result);
});

test('evidence: an explicit-absence routing keeps the attestation path', () => {
  const routing = {
    state: 'stale',
    reason: 'active-claim-stale',
    stale_age_ms: EVIDENCE_STALE_AGE_MS,
    active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
    evidence: { local_worktree: { status: 'absent', paths: [], reason: null } },
  } satisfies ConfirmBlockRouting;
  const records = [
    {
      path: resolve('/repo/primary'),
      branchRef: 'refs/heads/main',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
    {
      path: resolve('/repo/linked'),
      branchRef: 'refs/heads/issue/1-task',
      detached: false,
      bare: false,
      locked: false,
      prunable: true,
    },
  ];
  const overrides = {
    listWorktreeRecords: () => records,
    pathExists: (path: string) => path !== resolve('/repo/linked'),
  };
  const evidence = evidenceFixture({ routing, deps: overrides });
  const refused = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    evidence.deps,
  );
  assert.equal(refused.step1.outcome, 'blocked-prunable');
  assertRefusedBeforeMutation(
    evidence,
    refused,
    /condition 3.*neither stale-claim-\* nor released-claim-\*/,
  );
  const operator = evidenceFixture({ routing, deps: overrides });
  const attested = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    operator.deps,
  );
  assert.equal(attested.plan.removal?.ran, true, attested.result);
});

test('evidence: an entry changed within the quiet window refuses', () => {
  const tree = quietTree({
    [resolve('/repo/linked')]: {
      ...oldEntry({ isDirectory: true }),
      children: ['hot.txt'],
    },
    [resolve('/repo/linked/hot.txt')]: oldEntry({
      mtimeMs: 10 * EVIDENCE_HOUR - 60_000,
    }),
  });
  for (const apply of [false, true]) {
    const fixture = evidenceFixture({ tree });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply }),
      fixture.deps,
    );
    assertRefusedBeforeMutation(
      fixture,
      verdict,
      rx(
        `condition 4 (quiet-window): ${resolve('/repo/linked/hot.txt')} changed 60 s ago`,
      ),
    );
    assert.deepEqual(fixture.events, []);
  }
});

test('evidence: a recent entry in the private git-admin directory refuses', () => {
  const tree = quietTree({
    [resolve('/repo/primary/.git/worktrees/linked')]: {
      ...oldEntry({ isDirectory: true }),
      children: ['index'],
    },
    [resolve('/repo/primary/.git/worktrees/linked/index')]: oldEntry({
      mtimeMs: 10 * EVIDENCE_HOUR - 1000,
    }),
  });
  const fixture = evidenceFixture({ tree });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assertRefusedBeforeMutation(
    fixture,
    verdict,
    rx(`${join('.git', 'worktrees', 'linked', 'index')} changed`),
  );
});

test('evidence: a time in the future and an unreadable entry refuse', () => {
  const future = evidenceFixture({
    tree: quietTree({
      [resolve('/repo/linked')]: {
        ...oldEntry({ isDirectory: true }),
        children: ['f'],
      },
      [resolve('/repo/linked/f')]: oldEntry({ mtimeMs: 11 * EVIDENCE_HOUR }),
    }),
  });
  assertRefusedBeforeMutation(
    future,
    runLocalWorktreeRecovery(evidenceArgs({ apply: true }), future.deps),
    /condition 4.*time in the future/,
  );
  const unreadable = evidenceFixture({
    tree: quietTree({
      [resolve('/repo/linked')]: {
        ...oldEntry({ isDirectory: true }),
        children: ['gone'],
      },
    }),
  });
  assertRefusedBeforeMutation(
    unreadable,
    runLocalWorktreeRecovery(evidenceArgs({ apply: true }), unreadable.deps),
    /condition 4.*gone could not be read: ENOENT/,
  );
});

test('evidence: a multiply linked file with a recent change time does not refuse', () => {
  const fixture = evidenceFixture({
    tree: quietTree({
      [resolve('/repo/linked')]: {
        ...oldEntry({ isDirectory: true }),
        children: ['store'],
      },
      [resolve('/repo/linked/store')]: oldEntry({
        nlink: 4,
        ctimeMs: 10 * EVIDENCE_HOUR - 1000,
      }),
    }),
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.plan.removal?.ran, true, verdict.result);
});

test('evidence: the quiet window uses its own clock, never the helper clock or --now', () => {
  const tree = quietTree({
    [resolve('/repo/linked')]: {
      ...oldEntry({ isDirectory: true }),
      children: ['f'],
    },
    [resolve('/repo/linked/f')]: oldEntry({
      mtimeMs: 10 * EVIDENCE_HOUR - 60_000,
    }),
  });
  const fixture = evidenceFixture({
    tree,
    // A helper clock far in the future would make the entry look old.
    deps: { now: () => '2099-01-01T00:00:00Z' },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ now: '2099-01-01T00:00:00Z' }),
    fixture.deps,
  );
  assert.equal(verdict.ready, false);
  assert.match(verdict.result, /condition 4/);
});

test('evidence: a process working directory inside the worktree refuses', () => {
  for (const apply of [false, true]) {
    const fixture = evidenceFixture({
      procs: {
        '10': resolve('/elsewhere'),
        '4242': resolve('/repo/linked/src'),
      },
    });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply }),
      fixture.deps,
    );
    assertRefusedBeforeMutation(
      fixture,
      verdict,
      rx(
        `condition 5 (no-process-cwd): process 4242 has its working directory at ${resolve('/repo/linked/src')}`,
      ),
    );
    assert.deepEqual(fixture.events, []);
  }
});

test('evidence: a process that denies its /proc read is listed and does not refuse', () => {
  const fixture = evidenceFixture({
    procs: { '10': { code: 'EACCES' }, '11': resolve('/elsewhere') },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.plan.removal?.ran, true, verdict.result);
  assert.deepEqual(verdict.evidence?.processesNotInspected, {
    count: 1,
    sample: [{ pid: 10, reason: 'EACCES' }],
  });
});

test('evidence: another working-directory read error, or a platform without /proc, refuses', () => {
  const read = evidenceFixture({ procs: { '10': { code: 'EIO' } } });
  assertRefusedBeforeMutation(
    read,
    runLocalWorktreeRecovery(evidenceArgs({ apply: true }), read.deps),
    /condition 5.*EIO/,
  );
  const platform = evidenceFixture({
    ports: { proc: procPortsOf({ '1': resolve('/elsewhere') }, 'darwin') },
  });
  assertRefusedBeforeMutation(
    platform,
    runLocalWorktreeRecovery(evidenceArgs({ apply: true }), platform.deps),
    /condition 5.*cannot run on darwin/,
  );
});

test('evidence: a missing, closed, unlabeled, held, or mismatched record refuses an apply', () => {
  const cases: Array<{
    name: string;
    read: ConfirmationIssueRead;
    args?: Partial<Parameters<typeof runLocalWorktreeRecovery>[0]>;
    pattern: RegExp;
  }> = [
    {
      name: 'unreadable',
      read: { status: 'unreadable', error: 'gh failed' },
      pattern: /unreadable: gh failed/,
    },
    {
      name: 'closed',
      read: evidenceRead({ state: 'closed' }),
      pattern: /not open/,
    },
    {
      name: 'unlabeled',
      read: evidenceRead({ confirmationLabel: false }),
      pattern: /lacks the status:needs-confirmation label/,
    },
    {
      name: 'still held',
      read: evidenceRead({ authoringLabel: true }),
      pattern: /still carries the authoring label/,
    },
    {
      name: 'no counting record (untrusted author)',
      read: evidenceRead({ records: [] }),
      pattern: /matches no record/,
    },
    {
      name: 'another claim',
      read: evidenceRead({ records: [evidenceRecord({ claim: 'claim-y' })] }),
      pattern: /matches no record/,
    },
    {
      name: 'another subject',
      read: evidenceRead({
        records: [evidenceRecord({ subject: resolve('/repo/other') })],
      }),
      pattern: /matches no record/,
    },
    {
      name: 'another decision',
      read: evidenceRead({ records: [evidenceRecord({ decision: 'dec-2' })] }),
      pattern: /matches no record/,
    },
    {
      name: 'voided',
      read: evidenceRead({ records: [], voidedDecisions: ['dec-1'] }),
      pattern: /it is voided/,
    },
    {
      name: 'a counting location note',
      read: evidenceRead({ records: [evidenceRecord({ locationNote: true })] }),
      pattern: /counting location note/,
    },
    {
      name: 'a counting failure note',
      read: evidenceRead({ records: [evidenceRecord({ failureNote: true })] }),
      pattern: /counting failure note/,
    },
    {
      name: 'the claimed issue itself',
      read: evidenceRead(),
      args: { confirmation: { owner: 'o', repo: 'r', number: 1 } },
      pattern: /another issue of this repository/,
    },
    {
      name: 'another repository',
      read: evidenceRead(),
      args: { confirmation: { owner: 'x', repo: 'y', number: 5200 } },
      pattern: /another issue of this repository/,
    },
    {
      name: 'no confirmation named',
      read: evidenceRead(),
      args: { confirmation: null, decision: '' },
      pattern: /no --confirmation and --decision/,
    },
  ];
  for (const testCase of cases) {
    const fixture = evidenceFixture({
      ports: { readConfirmation: () => testCase.read },
    });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply: true, ...testCase.args }),
      fixture.deps,
    );
    assertRefusedBeforeMutation(
      fixture,
      verdict,
      new RegExp(
        `condition 6 \\(confirmation-record\\).*${testCase.pattern.source}`,
      ),
    );
    assert.deepEqual(fixture.events, [], `${testCase.name}: no clone lock`);
    assert.equal(fixture.state.made.length, 0, testCase.name);
  }
});

test('evidence: the record subject is the canonical path of the target, parent resolved', () => {
  // The target's parent is a link: the real parent is /real/repo.
  const realpathOrNull = (path: string): string | null =>
    path === resolve('/repo') ? resolve('/real/repo') : path;
  const withSubject = (subject: string) =>
    evidenceFixture({
      deps: { realpathOrNull },
      ports: {
        readConfirmation: () =>
          evidenceRead({ records: [evidenceRecord({ subject })] }),
      },
    });
  const matching = withSubject(resolve('/real/repo/linked'));
  const met = runLocalWorktreeRecovery(evidenceArgs(), matching.deps);
  assert.equal(condition(met, 6).status, 'met', condition(met, 6).detail);
  // The path as the operator typed it is not the canonical form.
  const typed = withSubject(resolve('/repo/linked'));
  const unmet = runLocalWorktreeRecovery(evidenceArgs(), typed.deps);
  assert.equal(condition(unmet, 6).status, 'unmet');
  assert.match(
    condition(unmet, 6).detail,
    rx(`subject ${resolve('/real/repo/linked')}`),
  );
});

test('evidence: the record is read from the named issue with the trusted label', () => {
  let seen: ConfirmationIssueInput | undefined;
  const fixture = evidenceFixture({
    ports: {
      readConfirmation: (input) => {
        seen = input;
        return evidenceRead();
      },
    },
  });
  runLocalWorktreeRecovery(evidenceArgs(), fixture.deps);
  assert.equal(seen?.number, 5200);
  assert.deepEqual(seen?.repository, EVIDENCE_REPOSITORY);
  assert.equal(seen?.confirmationLabel, 'status:needs-confirmation');
});

test('evidence: conditions that held before the clone lock but not at the recheck refuse before step 3 and create nothing', () => {
  let walks = 0;
  const hot = quietTree({
    [resolve('/repo/linked')]: {
      ...oldEntry({ isDirectory: true }),
      children: ['late.txt'],
    },
    [resolve('/repo/linked/late.txt')]: oldEntry({
      mtimeMs: 10 * EVIDENCE_HOUR - 1000,
    }),
  });
  const quiet = quietTree();
  const fixture = evidenceFixture({
    ports: {
      walk: {
        lstat: (path) => {
          // The first evaluation sees the quiet tree; the recheck, under the
          // clone lock, sees a write that landed in between.
          if (path === resolve('/repo/linked')) walks += 1;
          const tree = walks >= 2 ? hot : quiet;
          const entry = tree[path];
          if (entry === undefined) {
            throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
          }
          return entry;
        },
        readdir: (path) => (walks >= 2 ? hot : quiet)[path]?.children ?? [],
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.ready, false);
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(
    verdict.result,
    /no longer holds under the clone lock, so no destination was created.*condition 4.*late\.txt/,
  );
  assert.deepEqual(fixture.events, ['acquire', 'release']);
  assert.equal(fixture.state.made.length, 0);
  assert.equal(verdict.preserveDir, null);
});

test('evidence: a process that appears under the clone lock refuses before step 3', () => {
  let reads = 0;
  const fixture = evidenceFixture({
    ports: {
      proc: {
        platform: 'linux',
        listPids: () => {
          reads += 1;
          return ['7'];
        },
        readCwd: () =>
          reads >= 2 ? resolve('/repo/linked/src') : resolve('/elsewhere'),
        ownerUid: () => 1000,
        currentUid: 1000,
        realpath: (path) => path,
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(verdict.result, /condition 5.*process 7/);
});

test('evidence: a routing read after the first that no longer meets the basis stops the run', () => {
  const later: Array<[string, () => ConfirmBlockRouting]> = [
    [
      'an explicit-absence reason',
      () => evidenceRouting({ reason: 'active-claim-stale' }),
    ],
    [
      'a stale age that dropped below the floor',
      () => evidenceRouting({ stale_age_ms: EVIDENCE_HOUR }),
    ],
    [
      'a legacy claim',
      () =>
        evidenceRouting({
          active_claim: { claim_id: null, branch: 'issue/1-task' },
        }),
    ],
  ];
  for (const [name, change] of later) {
    let reads = 0;
    const fixture = evidenceFixture({
      routing: () => {
        reads += 1;
        return reads === 1 ? evidenceRouting() : change();
      },
    });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply: true }),
      fixture.deps,
    );
    assert.equal(verdict.mutated, false, name);
    assert.deepEqual(fixture.mutations, [], name);
    assert.equal(verdict.plan.removal?.ran ?? false, false, name);
    assert.match(verdict.result, /mechanical evidence no longer holds/, name);
    // The report agrees with the refusal: it no longer says the basis holds.
    assert.equal(verdict.evidence?.met, false, name);
    assert.equal(
      condition(
        verdict,
        name === 'a stale age that dropped below the floor' ? 1 : 3,
      ).status,
      'unmet',
      name,
    );
    assert.match(
      condition(
        verdict,
        name === 'a stale age that dropped below the floor' ? 1 : 3,
      ).detail,
      /under the clone lock/,
      name,
    );
  }
});

test('evidence: a routing that changes claim under the lock stops through the existing recheck', () => {
  let reads = 0;
  const fixture = evidenceFixture({
    routing: () => {
      reads += 1;
      return reads === 1
        ? evidenceRouting()
        : evidenceRouting({
            active_claim: { claim_id: 'claim-y', branch: 'issue/1-task' },
          });
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(verdict.result, /claim being recovered changed/);
  assert.equal(verdict.evidence?.met, false);
  assert.equal(condition(verdict, 3).status, 'unmet');
  assert.match(condition(verdict, 3).detail, /under the clone lock.*changed/);
});

test('evidence: an unsafe state root refuses in a dry run and before the clone lock', () => {
  for (const apply of [false, true]) {
    const fixture = evidenceFixture({
      state: {
        privacy: (path) => (path === resolve('/state') ? 'unsafe' : 'private'),
      },
    });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply }),
      fixture.deps,
    );
    assertRefusedBeforeMutation(
      fixture,
      verdict,
      /durable preserve destination: the state root is not owned and private/,
    );
    assert.deepEqual(fixture.events, []);
    assert.equal(verdict.preserveDir, null);
  }
});

test('evidence: a destination inspection that throws refuses with a verdict', () => {
  const fixture = evidenceFixture({
    ports: {
      guards: {
        ...virtualStateRoot().guards,
        realpath: () => {
          throw new Error('EIO');
        },
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assertRefusedBeforeMutation(
    fixture,
    verdict,
    /durable preserve destination: the inspection threw: EIO/,
  );
});

test('evidence: a state root that is missing refuses', () => {
  const fixture = evidenceFixture({
    ports: {
      guards: {
        ...virtualStateRoot().guards,
        lstat: () => 'absent',
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(evidenceArgs(), fixture.deps);
  assertRefusedBeforeMutation(fixture, verdict, /state root does not exist/);
});

test('evidence: a destination inside the target, the primary worktree, or the Git common directory refuses', () => {
  for (const [stateRoot, label] of [
    [resolve('/repo/linked/state'), 'target'],
    [resolve('/repo/primary/state'), 'primary worktree'],
    [resolve('/repo/primary/.git/state'), 'Git common directory'],
    [
      resolve('/repo/primary/.git/worktrees/linked/state'),
      'target admin directory',
    ],
  ] as const) {
    const fixture = evidenceFixture({ state: { stateRoot } });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply: true }),
      fixture.deps,
    );
    assertRefusedBeforeMutation(
      fixture,
      verdict,
      /durable preserve destination/,
    );
    assert.equal(fixture.state.made.length, 0, label);
    assert.deepEqual(fixture.events, [], label);
  }
});

test('evidence: a created destination that fails the privacy check stops before step 3 and names the path', () => {
  const fixture = evidenceFixture({
    state: {
      privacy: (path) =>
        path === EVIDENCE_DESTINATION ? 'tightenable' : 'private',
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.ready, false);
  assert.equal(verdict.plan.removal?.ran, false);
  assert.match(
    verdict.result,
    new RegExp(
      `${escText(resolve(EVIDENCE_DESTINATION))} was not prepared:.*not owned and private; it stays in place and nothing is written into it; the creation step had already changed: created ${escText(resolve('/state/idd-skill'))}, created ${escText(resolve('/state/idd-skill/lwr-preserved'))}; step 3 did not start`,
    ),
  );
  assert.equal(verdict.preserveDir, EVIDENCE_DESTINATION);
  assert.equal(verdict.mutated, true, 'the directory exists');
  assert.equal(verdict.evidence?.preserveDestination.created, true);
  // Nothing was written into it, and nothing was stashed, copied, or removed.
  assert.deepEqual(
    fixture.mutations.filter((entry) => !entry.startsWith('mkdir:')),
    [],
  );
  assert.deepEqual(fixture.events, ['acquire', 'release']);
});

test('evidence: a destination whose identity changes after creation stops before step 3', () => {
  const fixture = evidenceFixture({
    state: {
      // The creation step reads the destination twice; a third read is the
      // recheck right before step 3.
      identity: (path, read) =>
        path === EVIDENCE_DESTINATION && read >= 3
          ? 'id:replaced'
          : `id:${path}`,
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.ready, false);
  assert.match(
    verdict.result,
    /changed after inspection.*stays in place and step 3 did not start/,
  );
  assert.equal(verdict.preserveDir, EVIDENCE_DESTINATION);
  assert.equal(verdict.mutated, true);
  assert.deepEqual(
    fixture.mutations.filter((entry) => !entry.startsWith('mkdir:')),
    [],
  );
});

test('evidence: the prunable shortcut through an unreadable reason walks only the admin directory', () => {
  const calls: string[] = [];
  const fixture = evidenceFixture({
    routing: {
      state: 'local_worktree_occupied',
      reason: 'stale-claim-local-worktree-unreadable',
      stale_age_ms: EVIDENCE_STALE_AGE_MS,
      active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
      evidence: {
        local_worktree: {
          status: 'unreadable',
          paths: [resolve('/repo/linked')],
          reason: 'prunable',
        },
      },
    },
    ports: {
      walk: walkPortsOf(
        {
          [resolve('/repo/primary/.git/worktrees/linked')]: oldEntry({
            isDirectory: true,
          }),
        },
        calls,
      ),
    },
    deps: {
      listWorktreeRecords: () => [
        {
          path: resolve('/repo/primary'),
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
        {
          path: resolve('/repo/linked'),
          branchRef: 'refs/heads/issue/1-task',
          detached: false,
          bare: false,
          locked: false,
          prunable: true,
        },
      ],
      pathExists: (path) => path !== resolve('/repo/linked'),
      findWorktreeAdminDir: () => ({
        path: resolve('/repo/primary/.git/worktrees/linked'),
        error: null,
      }),
      // The lock check is skipped for the shortcut, so even a missing lock
      // does not stop it.
      checkLock: () => ({
        path: resolve('/repo/linked/.git/idd-claim.lock'),
        present: false,
      }),
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.step1.outcome, 'blocked-prunable');
  assert.equal(verdict.plan.removal?.ran, true, verdict.result);
  assert.deepEqual(
    [...new Set(calls)],
    [`lstat:${resolve('/repo/primary/.git/worktrees/linked')}`],
    'the vanished worktree itself is never walked',
  );
  assert.equal(verdict.evidence?.met, true);
  assert.equal(
    verdict.plan.prunableAdminCopy?.plannedTo,
    join(resolve(EVIDENCE_DESTINATION), 'prunable-gitdir'),
  );
  assert.equal(verdict.preserveDir, EVIDENCE_DESTINATION);
  assert.ok(
    fixture.mutations.includes(
      `copy:${resolve('/repo/primary/.git/worktrees/linked')}`,
    ),
  );
});

test('evidence: the prunable shortcut refuses when its admin directory changed within the window', () => {
  const fixture = evidenceFixture({
    routing: {
      state: 'local_worktree_occupied',
      reason: 'stale-claim-local-worktree-unreadable',
      stale_age_ms: EVIDENCE_STALE_AGE_MS,
      active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
      evidence: {
        local_worktree: {
          status: 'unreadable',
          paths: [resolve('/repo/linked')],
          reason: 'prunable',
        },
      },
    },
    ports: {
      walk: walkPortsOf({
        [resolve('/repo/primary/.git/worktrees/linked')]: oldEntry({
          isDirectory: true,
          mtimeMs: 10 * EVIDENCE_HOUR - 1000,
        }),
      }),
    },
    deps: {
      listWorktreeRecords: () => [
        {
          path: resolve('/repo/primary'),
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
        {
          path: resolve('/repo/linked'),
          branchRef: 'refs/heads/issue/1-task',
          detached: false,
          bare: false,
          locked: false,
          prunable: true,
        },
      ],
      pathExists: (path) => path !== resolve('/repo/linked'),
      findWorktreeAdminDir: () => ({
        path: resolve('/repo/primary/.git/worktrees/linked'),
        error: null,
      }),
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assertRefusedBeforeMutation(fixture, verdict, /condition 4/);
});

test('evidence: an admin directory that cannot be located refuses the shortcut', () => {
  const fixture = evidenceFixture({
    routing: {
      state: 'local_worktree_occupied',
      reason: 'stale-claim-local-worktree-unreadable',
      stale_age_ms: EVIDENCE_STALE_AGE_MS,
      active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
      evidence: {
        local_worktree: {
          status: 'unreadable',
          paths: [resolve('/repo/linked')],
          reason: 'prunable',
        },
      },
    },
    deps: {
      listWorktreeRecords: () => [
        {
          path: resolve('/repo/primary'),
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
        {
          path: resolve('/repo/linked'),
          branchRef: 'refs/heads/issue/1-task',
          detached: false,
          bare: false,
          locked: false,
          prunable: true,
        },
      ],
      pathExists: (path) => path !== resolve('/repo/linked'),
      findWorktreeAdminDir: () => ({ path: null, error: 'no pointer matched' }),
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assertRefusedBeforeMutation(
    fixture,
    verdict,
    /condition 4.*could not be located: no pointer matched/,
  );
});

test('evidence: after a partial apply the report lists what was preserved and where', () => {
  let stashListCalls = 0;
  const fixture = evidenceFixture({
    runGit: (argv) => {
      if (argv[0] === 'status') {
        return { ok: true, status: 0, stdout: ' M tracked.txt\n', stderr: '' };
      }
      if (argv[0] === 'stash' && argv[1] === 'list') {
        stashListCalls += 1;
        return {
          ok: true,
          status: 0,
          stdout:
            stashListCalls === 1
              ? ''
              : 'stash@{0}: On issue/1-task: idd-lwr claim-x',
          stderr: '',
        };
      }
      if (argv[0] === 'worktree' && argv[1] === 'remove') {
        return { ok: false, status: 1, stdout: '', stderr: 'boom' };
      }
      return cleanRepoRunGit(argv);
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.plan.removal?.ran, false);
  assert.equal(verdict.mutated, true);
  const locations = verdict.evidence?.locations;
  assert.equal(locations?.stashTag, 'idd-lwr claim-x');
  // The late-preservation pass of step 3 stashes again under this fake, which
  // reports a dirty tree every time, so the entry may be listed more than once.
  assert.ok((locations?.stashes.length ?? 0) >= 1);
  assert.ok(
    locations?.stashes.every(
      (entry) => entry === '.: stash@{0}: On issue/1-task: idd-lwr claim-x',
    ),
  );
  assert.equal(locations?.preserveDir, EVIDENCE_DESTINATION);
  assert.deepEqual(fixture.events, ['acquire', 'release']);
});

test('evidence: a refused run still reports a locations block with the tag and no artifacts', () => {
  const fixture = evidenceFixture({
    ports: { readTrusted: () => evidenceSnapshot('class-off') },
  });
  const verdict = runLocalWorktreeRecovery(evidenceArgs(), fixture.deps);
  assert.deepEqual(verdict.evidence?.locations, {
    stashTag: 'idd-lwr claim-x',
    stashes: [],
    backupRefs: [],
    preserveDir: null,
  });
});

test('evidence: the operator flag keeps its behavior and carries no evidence block', () => {
  const deps = fakeDeps();
  const verdict = runLocalWorktreeRecovery(
    baseArgs({ apply: true, operatorConfirmedNoLiveSession: true }),
    deps,
  );
  assert.equal(verdict.plan.removal?.ran, true);
  assert.equal(verdict.operatorConfirmed, true);
  assert.equal(verdict.evidence, undefined);
  assert.ok(!('evidence' in verdict));
});

// ---------------------------------------------------------------------------
// Mechanical evidence against a real git sandbox (#4969). Real git, real
// worktree, a real walk and a real state directory, with an injected clock and
// stubbed trusted read, record, and routing. The fake-based tests above cover
// each row of the verdict table; these pin the two acceptance criteria that a
// fake cannot, the durable preservation and the retry after a partial apply.
// ---------------------------------------------------------------------------

function realGit(
  cwd: string,
  argv: string[],
): { ok: boolean; status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('git', argv, {
    cwd,
    encoding: 'utf8',
    env: GIT_ENV,
  });
  return {
    ok: result.status === 0,
    status: result.status,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

interface RealEvidenceRun {
  sandbox: Sandbox;
  stateRoot: string;
  /** The real canonical path of the target, as the record's subject. */
  subject: string;
  run: (options?: {
    apply?: boolean;
    nowMs?: number;
    removalFails?: boolean;
    procs?: ProcPorts;
  }) => ReturnType<typeof runLocalWorktreeRecovery>;
}

function realEvidenceSandbox(issue: number): RealEvidenceRun {
  const branch = `issue/${issue}-task`;
  const sandbox = buildSandbox(branch);
  const claimId = `claim-${issue}`;
  execFileSync(
    process.execPath,
    [
      join(REPO_ROOT, 'scripts/claim-lock.mjs'),
      '--acquire',
      '--worktree',
      sandbox.linked,
      '--agent-id',
      'agent-x',
      '--claim-id',
      claimId,
    ],
    { cwd: sandbox.primary, encoding: 'utf8' },
  );
  const stateRoot = join(sandbox.root, 'state');
  mkdirSync(stateRoot, { mode: 0o700 });
  chmodSync(stateRoot, 0o700);
  const subject = realpathSync(sandbox.linked);
  const run: RealEvidenceRun['run'] = (options = {}) => {
    const apply = options.apply ?? true;
    const ports = createDefaultEvidencePorts({
      repository: EVIDENCE_REPOSITORY,
      env: { XDG_STATE_HOME: stateRoot },
    });
    const evidence: WorktreeRemnantEvidencePorts = {
      ...ports,
      readTrusted: () => evidenceSnapshot(),
      readConfirmation: () =>
        evidenceRead({
          records: [
            evidenceRecord({
              source: `o/r#${issue}`,
              claim: claimId,
              subject,
            }),
          ],
        }),
      nowMs: () => options.nowMs ?? Date.now(),
      proc: options.procs ?? procPortsOf({ '1': resolve('/elsewhere') }),
      // The destination name carries the time to the second, so each run's
      // clock names its own directory.
      guards: {
        ...ports.guards,
        now: () => new Date(options.nowMs ?? Date.now()),
      },
    };
    const gitFor = (argv: string[], cwd: string) =>
      realGit(cwd, apply ? argv : ['--no-optional-locks', ...argv]);
    const deps: LocalWorktreeRecoveryDeps = {
      cwd: () => sandbox.primary,
      listWorktreeRecords: (cwd) => {
        const listed = realGit(cwd, ['worktree', 'list', '--porcelain', '-z']);
        return listed.ok ? parseLocalWorktreeList(listed.stdout) : null;
      },
      confirmBlock: () => ({
        ok: true,
        routing: {
          state: 'local_worktree_occupied',
          reason: 'stale-claim-local-worktree-occupied',
          stale_age_ms: EVIDENCE_STALE_AGE_MS,
          active_claim: { claim_id: claimId, branch },
          evidence: {
            local_worktree: {
              status: 'occupied',
              paths: [sandbox.linked],
              reason: null,
            },
          },
        },
        error: null,
      }),
      checkLock: (worktree) => checkClaimLock(worktree),
      removeLockIfMatches: () => true,
      removeWorktreeIfLockMatches: (worktree, repo, _expected, force) =>
        options.removalFails
          ? { ok: false, status: 1, stdout: '', stderr: 'removal refused' }
          : realGit(repo, [
              'worktree',
              'remove',
              ...(force ? ['--force'] : []),
              worktree,
            ]),
      runGit: gitFor,
      pathExists: (path) => existsSync(path),
      readDirectoryIdentity: (path) => {
        const stat = statSync(path, { bigint: true });
        return {
          dev: stat.dev.toString(),
          ino: stat.ino.toString(),
          birthtimeNs: stat.birthtimeNs.toString(),
          ctimeNs: stat.ctimeNs.toString(),
        };
      },
      realpathOrNull: (path) => {
        try {
          return realpathSync(path);
        } catch {
          return null;
        }
      },
      readlinkOrNull: (path) => {
        try {
          return readlinkSync(path);
        } catch {
          return null;
        }
      },
      readPathFingerprint: pathFingerprintOnDisk,
      acquireCloneLock: () => ({
        path: join(sandbox.root, 'clone.lock'),
        token: 't',
      }),
      releaseCloneLock: () => {},
      resolveDevelopmentBranch: () => 'main',
      copyPath: copyPathWithSafeSymlinks,
      removePath: (path) => rmSync(path, { recursive: true, force: true }),
      ensurePreserveDir: () => {
        throw new Error('replaced by the evidence wrapper');
      },
      now: () => new Date().toISOString(),
      evidence,
    };
    return runLocalWorktreeRecovery(
      baseArgs({
        issue,
        worktree: sandbox.linked,
        apply,
        agentId: 'idd-lwr-test',
        mechanicalEvidence: true,
        confirmation: { owner: 'o', repo: 'r', number: 5200 },
        decision: 'dec-1',
      }),
      deps,
    );
  };
  return { sandbox, stateRoot, subject, run };
}

test('sandbox evidence: every condition holds, so the worktree is stashed, removed, and preserved under the state root', {
  skip: process.platform === 'win32',
}, () => {
  const fixture = realEvidenceSandbox(301);
  try {
    writeFileSync(join(fixture.sandbox.linked, 'untracked.txt'), 'new\n');
    // The files were just written, so the injected clock sits three hours on:
    // past the two-hour quiet window the stub trusted read reports.
    const verdict = fixture.run({ nowMs: Date.now() + 3 * EVIDENCE_HOUR });
    assert.equal(verdict.plan.removal?.ran, true, verdict.result);
    assert.equal(verdict.evidence?.met, true);
    assert.equal(verdict.operatorConfirmed, false);
    assert.equal(verdict.plan.stashes[0]?.stashed, true);
    const stashes = execFileSync('git', ['stash', 'list'], {
      cwd: fixture.sandbox.primary,
      encoding: 'utf8',
    });
    assert.match(stashes, /idd-lwr claim-301/);
    assert.equal(verdict.evidence?.locations?.stashTag, 'idd-lwr claim-301');
    const destination = verdict.preserveDir ?? '';
    assert.ok(
      destination.startsWith(
        join(fixture.stateRoot, 'idd-skill', 'lwr-preserved'),
      ),
      destination,
    );
    assert.match(basename(destination), /^301-\d{8}T\d{6}Z$/);
    assert.equal(lstatSync(destination).isDirectory(), true);
    assert.equal(lstatSync(destination).mode & 0o077, 0, 'owner only');
    assert.equal(
      lstatSync(join(fixture.stateRoot, 'idd-skill')).mode & 0o077,
      0,
    );
    const worktreeList = execFileSync(
      'git',
      ['worktree', 'list', '--porcelain'],
      { cwd: fixture.sandbox.primary, encoding: 'utf8' },
    );
    assert.ok(!gitPath(worktreeList).includes(gitPath(fixture.sandbox.linked)));
  } finally {
    fixture.sandbox.cleanup();
  }
});

test('sandbox evidence: a worktree written inside the quiet window refuses and mutates nothing', {
  skip: process.platform === 'win32',
}, () => {
  const fixture = realEvidenceSandbox(302);
  try {
    writeFileSync(join(fixture.sandbox.linked, 'untracked.txt'), 'new\n');
    const verdict = fixture.run({ nowMs: Date.now() });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.mutated, false);
    assert.match(verdict.result, /condition 4 \(quiet-window\)/);
    // The fixture's files were just written: the file clock can read a few
    // milliseconds ahead of the clock the walk uses, and a time in the future
    // counts as recent too.
    assert.match(
      verdict.result,
      /changed \d+ s ago, inside the quiet window|carries a time in the future/,
    );
    assert.equal(
      execFileSync('git', ['stash', 'list'], {
        cwd: fixture.sandbox.primary,
        encoding: 'utf8',
      }),
      '',
    );
    assert.equal(existsSync(join(fixture.stateRoot, 'idd-skill')), false);
    assert.equal(existsSync(fixture.sandbox.linked), true);
  } finally {
    fixture.sandbox.cleanup();
  }
});

test('sandbox evidence: after a partial apply a retry refuses while a walked entry changed, and names it', {
  skip: process.platform === 'win32',
}, () => {
  const fixture = realEvidenceSandbox(303);
  try {
    writeFileSync(join(fixture.sandbox.linked, 'untracked.txt'), 'new\n');
    const first = fixture.run({
      nowMs: Date.now() + 3 * EVIDENCE_HOUR,
      removalFails: true,
    });
    // Preservation was done, removal failed: the report says what was
    // preserved and where.
    assert.equal(first.plan.removal?.ran, false);
    assert.equal(first.plan.stashes[0]?.stashed, true);
    assert.equal(first.evidence?.locations?.stashes.length, 1);
    assert.ok(
      first.evidence?.locations?.preserveDir?.includes('lwr-preserved'),
    );
    assert.equal(existsSync(fixture.sandbox.linked), true);

    // The stash rewrote the index and removed the untracked file, so a retry
    // inside the window refuses before any mutation, whatever the cause, and
    // names the changed entry.
    const retry = fixture.run({ nowMs: Date.now() + EVIDENCE_HOUR });
    assert.equal(retry.ready, false);
    assert.equal(retry.mutated, false);
    assert.equal(retry.plan.stashes.length, 0);
    assert.match(retry.result, /condition 4 \(quiet-window\)/);
    const named = /(\/\S+) changed \d+ s ago/.exec(retry.result)?.[1] ?? '';
    assert.ok(
      named.startsWith(realpathSync(fixture.sandbox.primary)) ||
        named.startsWith(fixture.subject),
      named,
    );
    const stashes = execFileSync('git', ['stash', 'list'], {
      cwd: fixture.sandbox.primary,
      encoding: 'utf8',
    });
    assert.equal(stashes.trim().split('\n').length, 1, 'no second stash');

    // After the window the retry is allowed again; that is the caller's
    // choice, here it is only shown to be possible.
    const later = fixture.run({
      apply: false,
      nowMs: Date.now() + 4 * EVIDENCE_HOUR,
    });
    assert.equal(later.ready, true, later.result);
  } finally {
    fixture.sandbox.cleanup();
  }
});

test('sandbox evidence: a process whose working directory is inside the worktree refuses', {
  skip: process.platform !== 'linux',
}, () => {
  const fixture = realEvidenceSandbox(304);
  const child = spawn('sleep', ['30'], { cwd: fixture.sandbox.linked });
  try {
    const { proc } = createDefaultEvidencePorts({
      repository: EVIDENCE_REPOSITORY,
    });
    const verdict = fixture.run({
      nowMs: Date.now() + 3 * EVIDENCE_HOUR,
      procs: proc,
    });
    assert.equal(verdict.ready, false);
    assert.equal(verdict.mutated, false);
    assert.match(
      verdict.result,
      new RegExp(`condition 5.*process ${child.pid} has its working directory`),
    );
    assert.equal(existsSync(fixture.sandbox.linked), true);
  } finally {
    child.kill();
    fixture.sandbox.cleanup();
  }
});

test('sandbox evidence: a dry run through the CLI changes no entry the quiet-window walk covers', {
  skip: process.platform === 'win32',
}, (t) => {
  const sandbox = buildSandbox('issue/305-task');
  const restoreGh = stubGhForStaleClaim({
    issueNumber: 305,
    branch: 'issue/305-task',
    claimId: 'claim-305',
    createdAt: '2026-09-24T00:00:00Z',
  });
  try {
    // A staged file whose stat data is stale, so a plain `git status` has an
    // index refresh to write.
    const tracked = join(sandbox.linked, 'tracked.txt');
    writeFileSync(tracked, 'same\n');
    execFileSync('git', ['add', 'tracked.txt'], { cwd: sandbox.linked });
    const admin = execFileSync('git', ['rev-parse', '--absolute-git-dir'], {
      cwd: sandbox.linked,
      encoding: 'utf8',
    }).trim();
    const older = new Date(Date.now() - 60_000);
    utimesSync(tracked, older, older);
    const times = (path: string) => {
      const stat = lstatSync(path);
      return `${stat.mtimeMs}:${stat.ctimeMs}`;
    };
    const entries = () =>
      [
        join(admin, 'index'),
        join(admin, 'HEAD'),
        admin,
        tracked,
        sandbox.linked,
      ].map((path) => [path, times(path)]);

    // Control: a plain `git status` does rewrite the index here. If it does
    // not, the fixture cannot show anything.
    const beforeControl = times(join(admin, 'index'));
    execFileSync('git', ['status', '--short'], { cwd: sandbox.linked });
    if (times(join(admin, 'index')) === beforeControl) {
      t.skip('git did not rewrite the index for a plain status here');
      return;
    }
    utimesSync(tracked, older, older);
    execFileSync('git', ['add', 'tracked.txt'], { cwd: sandbox.linked });

    // The lock and tokens are written once, as the claimed session would have.
    prepareClaimLock(sandbox, 305);
    const before = entries();
    const result = runCli(
      sandbox,
      305,
      ['--operator-confirmed-no-live-session'],
      {},
      true,
    );
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).mutated, false);
    assert.deepEqual(entries(), before);
  } finally {
    restoreGh();
    sandbox.cleanup();
  }
});

test('evidence: a routing read that loses the basis stops the run before removal, whichever read it is', () => {
  const shortcutRecords = [
    {
      path: resolve('/repo/primary'),
      branchRef: 'refs/heads/main',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
    {
      path: resolve('/repo/linked'),
      branchRef: 'refs/heads/issue/1-task',
      detached: false,
      bare: false,
      locked: false,
      prunable: true,
    },
  ];
  const shapes: Array<{
    name: string;
    routing: ConfirmBlockRouting;
    deps: Partial<LocalWorktreeRecoveryDeps>;
  }> = [
    { name: 'ordinary', routing: evidenceRouting(), deps: {} },
    {
      name: 'prunable shortcut',
      routing: {
        state: 'local_worktree_occupied',
        reason: 'stale-claim-local-worktree-unreadable',
        stale_age_ms: EVIDENCE_STALE_AGE_MS,
        active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
        evidence: {
          local_worktree: {
            status: 'unreadable',
            paths: [resolve('/repo/linked')],
            reason: 'prunable',
          },
        },
      },
      deps: {
        listWorktreeRecords: () => shortcutRecords,
        pathExists: (path) => path !== resolve('/repo/linked'),
        findWorktreeAdminDir: () => ({
          path: resolve('/repo/primary/.git/worktrees/linked'),
          error: null,
        }),
      },
    },
  ];
  // Each way a later read can lose the basis, one read at a time.
  const losses: Array<[string, Partial<ConfirmBlockRouting>]> = [
    ['an explicit-absence reason', { reason: 'active-claim-stale' }],
    ['a stale age below the floor', { stale_age_ms: EVIDENCE_HOUR }],
    [
      'a legacy claim',
      { active_claim: { claim_id: null, branch: 'issue/1-task' } },
    ],
  ];
  for (const shape of shapes) {
    // The happy path: count the routing reads and note which one precedes the
    // removal.
    let reads = 0;
    let readsAtRemoval = -1;
    const happy = evidenceFixture({
      routing: () => {
        reads += 1;
        return shape.routing;
      },
      deps: shape.deps,
      runGit: (argv, cwd) => {
        if (argv[0] === 'worktree' && argv[1] === 'remove') {
          readsAtRemoval = reads;
        }
        return cleanRepoRunGit(argv, cwd);
      },
    });
    const happyVerdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply: true }),
      happy.deps,
    );
    assert.equal(happyVerdict.plan.removal?.ran, true, shape.name);
    assert.ok(readsAtRemoval >= 3, `${shape.name}: ${readsAtRemoval} reads`);

    for (let lost = 2; lost <= readsAtRemoval; lost += 1) {
      for (const [lossName, loss] of losses) {
        let index = 0;
        const fixture = evidenceFixture({
          routing: () => {
            index += 1;
            return index === lost
              ? { ...shape.routing, ...loss }
              : shape.routing;
          },
          deps: shape.deps,
        });
        const verdict = runLocalWorktreeRecovery(
          evidenceArgs({ apply: true }),
          fixture.deps,
        );
        const label = `${shape.name}, read ${lost} of ${readsAtRemoval}, ${lossName}`;
        assert.ok(
          !fixture.mutations.includes('worktree remove'),
          `${label}: the worktree was removed`,
        );
        assert.notEqual(verdict.plan.removal?.ran, true, label);
        assert.equal(verdict.evidence?.met, false, `${label}: report`);
      }
    }
  }
});

test('evidence: a created destination keeps the run mutated when step 3 stashes nothing and removal fails', () => {
  const fixture = evidenceFixture({
    runGit: (argv, cwd) =>
      argv[0] === 'worktree' && argv[1] === 'remove'
        ? { ok: false, status: 1, stdout: '', stderr: 'boom' }
        : cleanRepoRunGit(argv, cwd),
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.plan.removal?.ran, false);
  assert.equal(verdict.plan.stashes[0]?.stashed, false);
  assert.equal(verdict.preserveDir, EVIDENCE_DESTINATION);
  assert.equal(verdict.mutated, true, 'the preserve directory exists');
});

test('sandbox evidence: the CLI refuses --mechanical-evidence while GH_REPO is set', {
  skip: process.platform === 'win32',
}, () => {
  const sandbox = buildSandbox('issue/306-task');
  try {
    const result = spawnRecoveryCli(sandbox, 306, ['--mechanical-evidence'], {
      GH_REPO: 'someone/else',
    });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /refuses to run with GH_REPO set/);
    assert.equal(result.stdout, '');
  } finally {
    sandbox.cleanup();
  }
});

test('evidence: a process inside the private git-admin directory is outside condition 5', () => {
  const fixture = evidenceFixture({
    procs: { '7': resolve('/repo/primary/.git/worktrees/linked/sub') },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.plan.removal?.ran, true, verdict.result);
  assert.equal(condition(verdict, 5).status, 'met');
});

test('evidence: for the prunable shortcut the process check covers the admin directory', () => {
  const fixture = evidenceFixture({
    routing: {
      state: 'local_worktree_occupied',
      reason: 'stale-claim-local-worktree-unreadable',
      stale_age_ms: EVIDENCE_STALE_AGE_MS,
      active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
      evidence: {
        local_worktree: {
          status: 'unreadable',
          paths: [resolve('/repo/linked')],
          reason: 'prunable',
        },
      },
    },
    procs: { '7': resolve('/repo/primary/.git/worktrees/linked/sub') },
    deps: {
      listWorktreeRecords: () => [
        {
          path: resolve('/repo/primary'),
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
        {
          path: resolve('/repo/linked'),
          branchRef: 'refs/heads/issue/1-task',
          detached: false,
          bare: false,
          locked: false,
          prunable: true,
        },
      ],
      pathExists: (path) => path !== resolve('/repo/linked'),
      findWorktreeAdminDir: () => ({
        path: resolve('/repo/primary/.git/worktrees/linked'),
        error: null,
      }),
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assertRefusedBeforeMutation(fixture, verdict, /condition 5.*process 7/);
});

test('evidence: a process of another user inside the worktree does not refuse', () => {
  const fixture = evidenceFixture({
    ports: {
      proc: {
        ...procPortsOf({ '7': resolve('/repo/linked/src') }),
        ownerUid: () => 2000,
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.plan.removal?.ran, true, verdict.result);
});

test('evidence: a class switched off while the clone lock is awaited refuses before anything is created', () => {
  let reads = 0;
  const fixture = evidenceFixture({
    ports: {
      readTrusted: () => {
        reads += 1;
        return evidenceSnapshot(reads === 1 ? 'enabled' : 'class-off');
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(reads, 2, 'the trusted read runs again under the lock');
  assert.equal(verdict.ready, false);
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(
    verdict.result,
    /no longer holds under the clone lock, so no destination was created.*condition 1.*class-off/,
  );
  assert.deepEqual(fixture.events, ['acquire', 'release']);
  assert.equal(fixture.state.made.length, 0);
  assert.equal(verdict.preserveDir, null);
});

test('evidence: a decision voided while the clone lock is awaited refuses before anything is created', () => {
  let reads = 0;
  const fixture = evidenceFixture({
    ports: {
      readConfirmation: () => {
        reads += 1;
        return reads === 1
          ? evidenceRead()
          : evidenceRead({ records: [], voidedDecisions: ['dec-1'] });
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(reads, 2, 'the record is read again under the lock');
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(
    verdict.result,
    /no longer holds under the clone lock.*condition 6.*it is voided/,
  );
  assert.equal(fixture.state.made.length, 0);
});

const SHORTCUT_RECORDS = [
  {
    path: resolve('/repo/primary'),
    branchRef: 'refs/heads/main',
    detached: false,
    bare: false,
    locked: false,
    prunable: false,
  },
  {
    path: resolve('/repo/linked'),
    branchRef: 'refs/heads/issue/1-task',
    detached: false,
    bare: false,
    locked: false,
    prunable: true,
  },
];

function shortcutRouting(
  overrides: Partial<ConfirmBlockRouting> = {},
): ConfirmBlockRouting {
  return {
    state: 'local_worktree_occupied',
    reason: 'stale-claim-local-worktree-unreadable',
    stale_age_ms: EVIDENCE_STALE_AGE_MS,
    active_claim: { claim_id: 'claim-x', branch: 'issue/1-task' },
    evidence: {
      local_worktree: {
        status: 'unreadable',
        paths: [resolve('/repo/linked')],
        reason: 'prunable',
      },
    },
    ...overrides,
  };
}

test('evidence: the prunable shortcut without an admin-directory locator refuses', () => {
  const fixture = evidenceFixture({
    routing: shortcutRouting(),
    deps: {
      listWorktreeRecords: () => SHORTCUT_RECORDS,
      pathExists: (path) => path !== resolve('/repo/linked'),
      findWorktreeAdminDir: undefined,
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assertRefusedBeforeMutation(
    fixture,
    verdict,
    /condition 4.*no admin-directory locator is available.*condition 5/,
  );
  assert.deepEqual(fixture.events, []);
});

test('evidence: routing JSON with no claim ID never passes condition 3', () => {
  // The field is missing, so it reads as undefined, not null; the prunable
  // shortcut skips the lock check, so nothing else would stop it.
  const routing = shortcutRouting({
    active_claim: { branch: 'issue/1-task' } as unknown as {
      claim_id: string | null;
      branch: string | null;
    },
  });
  for (const apply of [false, true]) {
    const fixture = evidenceFixture({
      routing,
      deps: {
        listWorktreeRecords: () => SHORTCUT_RECORDS,
        pathExists: (path) => path !== resolve('/repo/linked'),
        findWorktreeAdminDir: () => ({
          path: resolve('/repo/primary/.git/worktrees/linked'),
          error: null,
        }),
      },
    });
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply }),
      fixture.deps,
    );
    assertRefusedBeforeMutation(
      fixture,
      verdict,
      /condition 3 \(stale-or-released-claim\).*no claim ID/,
    );
    assert.equal(condition(verdict, 6).status, 'unmet');
  }
});

test('evidence: the worktree records are read again under the clone lock', () => {
  let listings = 0;
  const base = [
    {
      path: resolve('/repo/primary'),
      branchRef: 'refs/heads/main',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
    {
      path: resolve('/repo/linked'),
      branchRef: 'refs/heads/issue/1-task',
      detached: false,
      bare: false,
      locked: false,
      prunable: false,
    },
  ];
  const fixture = evidenceFixture({
    deps: {
      // A worktree is registered at the state root once the lock is awaited.
      listWorktreeRecords: () => {
        listings += 1;
        return listings === 1
          ? base
          : [
              ...base,
              {
                path: resolve('/state'),
                branchRef: 'refs/heads/issue/9-other',
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
              },
            ];
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.ok(listings >= 2, 'the worktree list is read again under the lock');
  assert.equal(verdict.ready, false);
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(
    verdict.result,
    /refused under the clone lock, so nothing was created.*inside protected worktree/,
  );
  assert.equal(fixture.state.made.length, 0);
});

test('evidence: a worktree list that fails under the clone lock refuses before anything is created', () => {
  let listings = 0;
  const fixture = evidenceFixture({
    deps: {
      listWorktreeRecords: () => {
        listings += 1;
        return listings === 1
          ? [
              {
                path: resolve('/repo/primary'),
                branchRef: 'refs/heads/main',
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
              },
              {
                path: resolve('/repo/linked'),
                branchRef: 'refs/heads/issue/1-task',
                detached: false,
                bare: false,
                locked: false,
                prunable: false,
              },
            ]
          : null;
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(verdict.result, /refused under the clone lock/);
});

test('evidence: a registered worktree path that does not exist yet still protects the destination', () => {
  const fixture = evidenceFixture({
    deps: {
      listWorktreeRecords: () => [
        {
          path: resolve('/repo/primary'),
          branchRef: 'refs/heads/main',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
        {
          path: resolve('/repo/linked'),
          branchRef: 'refs/heads/issue/1-task',
          detached: false,
          bare: false,
          locked: false,
          prunable: false,
        },
        // Registered, and absent on disk: the destination lies beneath it.
        {
          path: resolve('/state/idd-skill'),
          branchRef: 'refs/heads/issue/9-other',
          detached: false,
          bare: false,
          locked: false,
          prunable: true,
        },
      ],
    },
  });
  for (const apply of [false, true]) {
    const verdict = runLocalWorktreeRecovery(
      evidenceArgs({ apply }),
      fixture.deps,
    );
    assertRefusedBeforeMutation(
      fixture,
      verdict,
      new RegExp(
        `durable preserve destination: the destination .* is inside ${escText(resolve('/state/idd-skill'))}`,
      ),
    );
  }
  assert.equal(fixture.state.made.length, 0);
});

test('evidence: a creation step that fails after making a parent still reports the run as mutated', () => {
  const fixture = evidenceFixture({
    state: { mkdirFails: resolve('/state/idd-skill/lwr-preserved') },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.ready, false);
  assert.equal(verdict.plan.removal?.ran, false);
  // The first parent was made before the second mkdir failed; the destination
  // itself does not exist.
  assert.deepEqual(fixture.state.made, [resolve('/state/idd-skill')]);
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.preserveDir, null);
  assert.equal(verdict.evidence?.preserveDestination.created, false);
  assert.match(
    verdict.result,
    new RegExp(
      `was not prepared: could not prepare .*ENOSPC.*the creation step had already changed: created ${escText(resolve('/state/idd-skill'))}; step 3 did not start`,
    ),
  );
  assert.deepEqual(
    fixture.mutations.filter((entry) => !entry.startsWith('mkdir:')),
    [],
  );
});

test('evidence: a creation step that restricts a parent before failing reports it', () => {
  const fixture = evidenceFixture({
    state: {
      dirs: [resolve('/state/idd-skill')],
      // The parent lets others in until the creation step restricts it.
      privacy: (path) =>
        path === resolve('/state/idd-skill') ? 'tightenable' : 'private',
      mkdirFails: resolve('/state/idd-skill/lwr-preserved'),
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.mutated, true);
  assert.equal(verdict.preserveDir, null);
  assert.match(
    verdict.result,
    new RegExp(
      `the creation step had already changed: restricted ${escText(resolve('/state/idd-skill'))} to its owner`,
    ),
  );
});

test('evidence: a claim lock that stops matching under the clone lock turns condition 3 unmet', () => {
  let locks = 0;
  const fixture = evidenceFixture({
    deps: {
      checkLock: () => {
        locks += 1;
        // Step 1 sees the recovered claim's lock; the recheck sees another.
        return {
          path: resolve('/repo/linked/.git/idd-claim.lock'),
          present: true,
          holder: {
            agentId: 'agent-x',
            claimId: locks === 1 ? 'claim-x' : 'claim-y',
            acquiredAt: '2026-09-24T00:00:00Z',
          },
        };
      },
    },
  });
  const verdict = runLocalWorktreeRecovery(
    evidenceArgs({ apply: true }),
    fixture.deps,
  );
  assert.equal(verdict.mutated, false);
  assert.deepEqual(fixture.mutations, []);
  assert.match(verdict.result, /claim lock no longer matches/);
  assert.equal(verdict.evidence?.met, false);
  assert.equal(condition(verdict, 3).status, 'unmet');
  assert.match(condition(verdict, 3).detail, /under the clone lock.*lock/);
});

// ---------------------------------------------------------------------------
// Bounded preserved-path `git clean` (issue #5224)
// ---------------------------------------------------------------------------

/** Non-throwing `git <argv>` in `cwd`, shaped like the production runner but
 * with the sanitized fixture environment, so a hook's `GIT_DIR` cannot point a
 * clean at a real repository. */
function realRunGit(argv: string[], cwd: string): LocalGitCommandResult {
  try {
    const stdout = execFileSync('git', argv, {
      cwd,
      env: fixtureEnv(),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { ok: true, status: 0, stdout, stderr: '' };
  } catch (error) {
    const execError = error as {
      status?: number | null;
      stdout?: string;
      stderr?: string;
      message?: string;
    };
    return {
      ok: false,
      status: execError.status ?? null,
      stdout: execError.stdout ?? '',
      stderr: execError.stderr ?? execError.message ?? '',
    };
  }
}

let probedArgumentLimit: { limit: number | null; reason: string } | undefined;

/** The smallest probed argv size, in bytes, that the host refuses with
 * `E2BIG`, or null with the reason the tests that need it skip: the host
 * accepts every probed size (up to 16 MiB, where a padded path would pass
 * PATH_MAX), the platform reports a different error for an oversized command
 * line, or the probe itself failed. Probing instead of reading
 * `getconf ARG_MAX` matters: with an unlimited stack `getconf` reports a small
 * legacy value while the kernel accepts several MiB, and CI runners differ
 * from developer hosts. The probe starts `node` with one argument per KiB, so
 * a size that fits runs a no-op and a size that does not fails before the
 * child starts. */
function probeHostArgumentLimit(): {
  limit: number | null;
  reason: string;
} {
  if (probedArgumentLimit !== undefined) return probedArgumentLimit;
  const unsupported = {
    limit: null,
    reason: 'this platform reports no E2BIG for an oversized command line',
  };
  if (process.platform === 'win32') {
    probedArgumentLimit = unsupported;
    return unsupported;
  }
  const chunk = 'x'.repeat(1023);
  probedArgumentLimit = {
    limit: null,
    reason: 'the host accepts every probed argument size',
  };
  for (let bytes = 256 * 1024; bytes <= 16 * 1024 * 1024; bytes *= 2) {
    const probe = spawnSync(
      process.execPath,
      ['-e', '0', ...Array.from({ length: bytes / 1024 }, () => chunk)],
      { stdio: 'ignore', timeout: 30_000 },
    );
    const code = (probe.error as NodeJS.ErrnoException | undefined)?.code;
    if (code === 'E2BIG') {
      probedArgumentLimit = { limit: bytes, reason: '' };
      break;
    }
    if (probe.error !== undefined || probe.status !== 0) {
      probedArgumentLimit = {
        limit: null,
        reason: `the argument-limit probe failed at ${bytes} bytes (${code ?? `exit ${probe.status}`})`,
      };
      break;
    }
  }
  return probedArgumentLimit;
}

/** The recorded argv: 80000 `:(literal)ignored/N.txt` pathspecs, 2228904
 * argv bytes together with `clean`, `-fdx`, and `--`. */
const RECORDED_ARGV_COUNT = 80_000;
const RECORDED_ARGV_BYTES = 2_228_904;

/** Preserved paths under `ignored/` whose literal pathspecs together reach
 * `targetBytes`. They start with the recorded `ignored/N.txt` shape, all
 * 80000 of them, and only grow past that, for a host whose limit is higher,
 * with absent paths padded by long directory segments. A padded path stays
 * under macOS's 1024-byte `PATH_MAX`, though no test materializes one. The
 * padding keeps the argument count near 100000: a spread of several hundred
 * thousand arguments overflows the JavaScript call stack in Node itself,
 * which would hide the spawn failure under test. */
function oversizedIgnoredPaths(targetBytes: number): string[] {
  const paths: string[] = [];
  let bytes = 0;
  const add = (path: string): void => {
    paths.push(path);
    bytes += Buffer.byteLength(`:(literal)${path}`) + 1;
  };
  for (let index = 0; index < RECORDED_ARGV_COUNT; index += 1) {
    add(`ignored/${index}.txt`);
  }
  const padding = Array.from({ length: 4 }, (_, index) =>
    String(index).repeat(200),
  ).join('/');
  for (let index = RECORDED_ARGV_COUNT; bytes < targetBytes; index += 1) {
    add(`ignored/${padding}/${index}.txt`);
  }
  return paths;
}

/** Pathspec bytes of exactly the recorded 80000 paths: asking for no more
 * yields the recorded set alone, with no padded path. */
const RECORDED_PATHSPEC_BYTES = oversizedIgnoredPaths(0).reduce(
  (total, path) => total + Buffer.byteLength(`:(literal)${path}`) + 1,
  0,
);

/** Argv bytes that exceed both the recorded argv and the probed host limit. */
function oversizedTargetBytes(limit: number): number {
  return Math.max(RECORDED_ARGV_BYTES, Math.ceil(limit * 1.25));
}

function initIgnoredFixtureRepo(repo: string): void {
  execFileSync('git', ['init', '--quiet', '-b', 'main'], {
    cwd: repo,
    env: fixtureEnv(),
    stdio: 'ignore',
  });
  writeFileSync(join(repo, '.gitignore'), 'ignored/\n');
  mkdirSync(join(repo, 'ignored'));
}

test('one git clean argv beyond the OS limit fails with E2BIG before git starts', {
  skip: process.platform === 'win32',
}, (context) => {
  const { limit, reason } = probeHostArgumentLimit();
  if (limit === null) {
    context.skip(reason);
    return;
  }
  const repo = mkdtempSync(join(tmpdir(), 'idd-lwr-e2big-'));
  try {
    initIgnoredFixtureRepo(repo);
    const paths = oversizedIgnoredPaths(oversizedTargetBytes(limit));
    const kept = join(repo, paths[0] as string);
    mkdirSync(dirname(kept), { recursive: true });
    writeFileSync(kept, 'kept\n');
    const argv = [
      'clean',
      '-fdx',
      '--',
      ...paths.map((path) => `:(literal)${path}`),
    ];
    let failure: NodeJS.ErrnoException | null = null;
    try {
      execFileSync('git', argv, {
        cwd: repo,
        env: fixtureEnv(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (error) {
      failure = error as NodeJS.ErrnoException;
    }
    if (failure === null) {
      // Git started and succeeded, so the host accepted the argv. The
      // throwaway repo is the only thing it could have cleaned, and the
      // premise of this regression cannot be observed here.
      context.skip('git accepted the oversized argv on this host');
      return;
    }
    assert.equal(
      failure?.code,
      'E2BIG',
      `expected the spawn to fail before git started, got ${failure.code} (exit ${(failure as { status?: unknown }).status}): ${failure.message}`,
    );
    assert.equal(
      readFileSync(kept, 'utf8'),
      'kept\n',
      'the failed spawn must remove nothing',
    );
  } finally {
    rmSync(repo, { recursive: true, force: true });
  }
});

interface OversizedCleanupFixture {
  repo: string;
  preserve: string;
  entries: IgnoredFileEntry[];
  realPaths: string[];
  backups: Map<string, string>;
  deps: Parameters<
    typeof cleanPreservedIgnoredFilesBeforeDestructiveRemoval
  >[2];
  cleanCalls: string[][];
  cleanup: () => void;
}

/** A throwaway repo whose preserved set is the oversized path list. Only the
 * first, middle, and last paths are real ignored files; the rest are already
 * absent, which the cleanup allows, so the fixture needs no 80000 files while
 * every batch still spawns real `git status` and `git clean`. */
function buildOversizedCleanupFixture(
  targetBytes: number,
  afterClean: (
    cleanCount: number,
    fixture: OversizedCleanupFixture,
  ) => void = () => {},
): OversizedCleanupFixture {
  const repo = mkdtempSync(join(tmpdir(), 'idd-lwr-bounded-clean-'));
  const preserve = mkdtempSync(
    join(tmpdir(), 'idd-lwr-bounded-clean-preserve-'),
  );
  try {
    return populateOversizedCleanupFixture(
      repo,
      preserve,
      targetBytes,
      afterClean,
    );
  } catch (error) {
    rmSync(repo, { recursive: true, force: true });
    rmSync(preserve, { recursive: true, force: true });
    throw error;
  }
}

function populateOversizedCleanupFixture(
  repo: string,
  preserve: string,
  targetBytes: number,
  afterClean: (cleanCount: number, fixture: OversizedCleanupFixture) => void,
): OversizedCleanupFixture {
  initIgnoredFixtureRepo(repo);
  const paths = oversizedIgnoredPaths(targetBytes);
  // Real files only among the recorded-shape paths: a padded path could pass
  // the pathname limit of a host such as macOS.
  const realIndexes = new Set([
    0,
    Math.floor(RECORDED_ARGV_COUNT / 2),
    RECORDED_ARGV_COUNT - 1,
  ]);
  const roots = [repo, join(repo, '.git')];
  const realPaths: string[] = [];
  const backups = new Map<string, string>();
  const entries = paths.map((path, index): IgnoredFileEntry => {
    const copiedTo = join(preserve, path);
    if (!realIndexes.has(index)) {
      return {
        scope: '.',
        path,
        copiedTo,
        sourceFingerprint: 'already-absent',
        destinationFingerprint: 'already-absent',
        copyFailed: false,
      };
    }
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), `ignored content ${index}\n`);
    mkdirSync(dirname(copiedTo), { recursive: true });
    copyFileSync(join(repo, path), copiedTo);
    realPaths.push(path);
    backups.set(path, readFileSync(copiedTo, 'utf8'));
    return {
      scope: '.',
      path,
      copiedTo,
      sourceFingerprint: pathFingerprintOnDisk(join(repo, path), roots),
      destinationFingerprint: pathFingerprintOnDisk(copiedTo, roots),
      copyFailed: false,
    };
  });
  const cleanCalls: string[][] = [];
  const fixture: OversizedCleanupFixture = {
    repo,
    preserve,
    entries,
    realPaths,
    backups,
    cleanCalls,
    deps: {
      runGit: (argv, cwd) => {
        const result = realRunGit(argv, cwd);
        if (argv[0] === 'clean') {
          cleanCalls.push(argv);
          afterClean(cleanCalls.length, fixture);
        }
        return result;
      },
      pathExists: (path) => existsSync(path) || isDanglingLink(path),
      readPathFingerprint: (path, roots, options) =>
        pathFingerprintOnDisk(path, roots, options),
    },
    cleanup: () => {
      rmSync(repo, { recursive: true, force: true });
      rmSync(preserve, { recursive: true, force: true });
    },
  };
  return fixture;
}

function isDanglingLink(path: string): boolean {
  try {
    return lstatSync(path).isSymbolicLink();
  } catch {
    return false;
  }
}

function pathspecBytes(argv: readonly string[]): number {
  return argv
    .slice(argv.indexOf('--') + 1)
    .reduce((total, spec) => total + Buffer.byteLength(spec) + 1, 0);
}

test('the bounded preserved cleanup removes an oversized path set without E2BIG', {
  skip: process.platform === 'win32',
}, (context) => {
  const { limit, reason } = probeHostArgumentLimit();
  if (limit === null) {
    context.skip(reason);
    return;
  }
  const fixture = buildOversizedCleanupFixture(oversizedTargetBytes(limit));
  try {
    const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
      fixture.entries,
      fixture.repo,
      fixture.deps,
    );
    assert.equal(error, null);
    assert.ok(fixture.cleanCalls.length > 1, 'the set needs several batches');
    for (const argv of fixture.cleanCalls) {
      assert.ok(
        pathspecBytes(argv) < 32 * 1024,
        `a clean batch carried ${pathspecBytes(argv)} pathspec bytes`,
      );
    }
    for (const path of fixture.realPaths) {
      assert.equal(existsSync(join(fixture.repo, path)), false, path);
      assert.equal(
        readFileSync(join(fixture.preserve, path), 'utf8'),
        fixture.backups.get(path),
        `the preserved copy of ${path} must stay unchanged`,
      );
    }
  } finally {
    fixture.cleanup();
  }
});

test('a preserved path that failed the pre-clean check is not removed and no clean starts', () => {
  const fixture = buildOversizedCleanupFixture(RECORDED_PATHSPEC_BYTES);
  try {
    const changed = fixture.realPaths[1] as string;
    writeFileSync(join(fixture.repo, changed), 'edited after the copy\n');
    const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
      fixture.entries,
      fixture.repo,
      fixture.deps,
    );
    assert.equal(
      error,
      `preserved ignored path ./${changed} changed contents or identity before cleanup`,
    );
    assert.deepEqual(fixture.cleanCalls, []);
    for (const path of fixture.realPaths) {
      assert.equal(existsSync(join(fixture.repo, path)), true, path);
      assert.equal(
        readFileSync(join(fixture.preserve, path), 'utf8'),
        fixture.backups.get(path),
        `the preserved copy of ${path} must stay unchanged`,
      );
    }
    assert.equal(
      readFileSync(join(fixture.repo, changed), 'utf8'),
      'edited after the copy\n',
    );
  } finally {
    fixture.cleanup();
  }
});

test('a path edited after earlier batches were cleaned stops the later batches', () => {
  let lastPath = '';
  const fixture = buildOversizedCleanupFixture(
    RECORDED_PATHSPEC_BYTES,
    (cleanCount, current) => {
      if (cleanCount !== 1) return;
      lastPath = current.realPaths[2] as string;
      writeFileSync(join(current.repo, lastPath), 'edited between batches\n');
    },
  );
  try {
    const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
      fixture.entries,
      fixture.repo,
      fixture.deps,
    );
    const [first, middle] = fixture.realPaths as [string, string, string];
    assert.equal(
      error,
      `preserved ignored path ./${lastPath} changed contents or identity before cleanup; removed so far: ${JSON.stringify([`./${first}`, `./${middle}`])}; still present: ${JSON.stringify([`./${lastPath}`])}`,
    );
    assert.equal(existsSync(join(fixture.repo, first)), false);
    assert.equal(existsSync(join(fixture.repo, middle)), false);
    assert.equal(
      readFileSync(join(fixture.repo, lastPath), 'utf8'),
      'edited between batches\n',
    );
    assert.ok(fixture.cleanCalls.length > 1);
    for (const argv of fixture.cleanCalls) {
      assert.equal(
        argv.includes(`:(literal)${lastPath}`),
        false,
        'the batch holding the edited path must not be cleaned',
      );
    }
    for (const path of fixture.realPaths) {
      assert.equal(
        readFileSync(join(fixture.preserve, path), 'utf8'),
        fixture.backups.get(path),
        `the preserved copy of ${path} must stay unchanged`,
      );
    }
  } finally {
    fixture.cleanup();
  }
});

// In-memory cleanup stage: paths live in a set, `git status` lists the ones
// still present, and `git clean` removes the named ones. Hooks inject the
// failure under test.
interface FakeCleanStage {
  present: Set<string>;
  /** Paths whose presence cannot be read (the fake reports `unknown`). */
  unreadable: Set<string>;
  notIgnored: Set<string>;
  fingerprints: Map<string, string>;
  statusCalls: string[][];
  cleanRuns: string[][];
  onClean: (
    argv: string[],
    stage: FakeCleanStage,
  ) => LocalGitCommandResult | null;
  onBatchStatus: (stage: FakeCleanStage) => void;
}

function fakeCleanStage(present: readonly string[]): FakeCleanStage {
  return {
    present: new Set(present),
    unreadable: new Set(),
    notIgnored: new Set(),
    fingerprints: new Map(),
    statusCalls: [],
    cleanRuns: [],
    onClean: () => null,
    onBatchStatus: () => {},
  };
}

function fakeCleanDeps(
  stage: FakeCleanStage,
): Parameters<typeof cleanPreservedIgnoredFilesBeforeDestructiveRemoval>[2] {
  return {
    runGit: (argv, cwd) => {
      if (argv[0] === 'status') {
        stage.statusCalls.push(argv);
        const limited = argv.includes('--');
        if (limited) stage.onBatchStatus(stage);
        const specs = limited
          ? new Set(
              argv
                .slice(argv.indexOf('--') + 1)
                .map((spec) => spec.replace(':(literal)', '')),
            )
          : null;
        const listed = [...stage.present]
          .map((path) => relative(cwd, path))
          .filter(
            (path) =>
              path !== '' && !path.startsWith('..') && !isAbsolute(path),
          )
          .map((path) => path.split(sep).join('/'))
          .filter((path) => specs === null || specs.has(path))
          .filter((path) => !stage.notIgnored.has(join(cwd, path)));
        return {
          ok: true,
          status: 0,
          stdout: listed.map((path) => `!! ${path}\0`).join(''),
          stderr: '',
        };
      }
      if (argv[0] === 'clean') {
        stage.cleanRuns.push(argv);
        const injected = stage.onClean(argv, stage);
        if (injected !== null) return injected;
        for (const spec of argv.slice(argv.indexOf('--') + 1)) {
          stage.present.delete(join(cwd, spec.replace(':(literal)', '')));
        }
        return { ok: true, status: 0, stdout: '', stderr: '' };
      }
      if (argv[0] === 'rev-parse') {
        return { ok: true, status: 0, stdout: `${cwd}/.git\n`, stderr: '' };
      }
      return { ok: true, status: 0, stdout: '', stderr: '' };
    },
    // A real unreadable path collapses to "not present" in `pathExists`, which
    // is why the cleanup asks for the three-state presence instead.
    pathExists: (path) =>
      stage.present.has(path) && !stage.unreadable.has(path),
    pathPresence: (path) =>
      stage.unreadable.has(path)
        ? 'unknown'
        : stage.present.has(path)
          ? 'present'
          : 'absent',
    readPathFingerprint: (path) => stage.fingerprints.get(path) ?? 'fp',
  };
}

function fakeEntry(scope: string, path: string): IgnoredFileEntry {
  return {
    scope,
    path,
    copiedTo: `/preserve/${scope}/${path}`,
    sourceFingerprint: 'fp',
    destinationFingerprint: 'fp',
    copyFailed: false,
  };
}

/** A budget that fits two of the short pathspecs below per batch. */
const TWO_PER_BATCH = 50;

const SIX_PATHS = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6'];

function sixPathStage(): {
  stage: FakeCleanStage;
  entries: IgnoredFileEntry[];
} {
  return {
    stage: fakeCleanStage(SIX_PATHS.map((path) => join(resolve('/t'), path))),
    entries: SIX_PATHS.map((path) => fakeEntry('.', path)),
  };
}

test('splitPreservedCleanPaths keeps order and never builds an empty batch', () => {
  assert.deepEqual(splitPreservedCleanPaths([]), []);
  const paths = ['a', 'b', 'c', 'd', 'e'];
  const cost = Buffer.byteLength(':(literal)a') + 10;
  assert.deepEqual(splitPreservedCleanPaths(paths, cost * 2), [
    ['a', 'b'],
    ['c', 'd'],
    ['e'],
  ]);
  assert.deepEqual(splitPreservedCleanPaths(paths, cost * 2 - 1), [
    ['a'],
    ['b'],
    ['c'],
    ['d'],
    ['e'],
  ]);
  assert.deepEqual(splitPreservedCleanPaths(paths).flat(), paths);
});

test('splitPreservedCleanPaths gives an oversized pathspec its own batch', () => {
  const huge = 'x'.repeat(100);
  assert.deepEqual(splitPreservedCleanPaths(['a', huge, 'b'], 60), [
    ['a'],
    [huge],
    ['b'],
  ]);
});

test('splitPreservedCleanPaths charges UTF-8 bytes, not characters', () => {
  // `é` is one character but two bytes, so two of them cost 4 more bytes.
  const ascii = Buffer.byteLength(':(literal)a') + 10;
  const accented = Buffer.byteLength(':(literal)é') + 10;
  assert.equal(accented, ascii + 1);
  assert.deepEqual(splitPreservedCleanPaths(['é', 'é', 'é'], accented * 2), [
    ['é', 'é'],
    ['é'],
  ]);
  assert.deepEqual(splitPreservedCleanPaths(['é', 'é'], accented * 2 - 1), [
    ['é'],
    ['é'],
  ]);
});

test('every scope is checked before the first clean, so a later scope failure removes nothing', () => {
  const stage = fakeCleanStage([resolve('/t/a'), resolve('/t/sub/b')]);
  stage.notIgnored.add(resolve('/t/sub/b'));
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    [fakeEntry('.', 'a'), fakeEntry('sub', 'b')],
    resolve('/t'),
    fakeCleanDeps(stage),
  );
  assert.equal(
    error,
    'preserved ignored path sub/b changed status before cleanup',
  );
  assert.deepEqual(stage.cleanRuns, []);
  assert.equal(stage.present.has(resolve('/t/a')), true);
});

test('a preserved path that names the scope root is refused before any git call', () => {
  const stage = fakeCleanStage([resolve('/t/a')]);
  for (const path of ['.', './']) {
    const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
      [fakeEntry('.', 'a'), fakeEntry('.', path)],
      resolve('/t'),
      fakeCleanDeps(stage),
    );
    assert.equal(error, `ignored path ./${path} is unsafe`);
  }
  assert.deepEqual(stage.statusCalls, []);
  assert.deepEqual(stage.cleanRuns, []);
});

test('each batch is rechecked with its own pathspecs and cleaned with only those', () => {
  const { stage, entries } = sixPathStage();
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(error, null);
  assert.deepEqual(
    stage.cleanRuns.map((argv) => argv.slice(3)),
    [
      [':(literal)p1', ':(literal)p2'],
      [':(literal)p3', ':(literal)p4'],
      [':(literal)p5', ':(literal)p6'],
    ],
  );
  const [whole, ...batches] = stage.statusCalls;
  assert.equal(whole?.includes('--'), false, 'pass 1 reads the whole scope');
  assert.deepEqual(
    batches.map((argv) => argv.slice(argv.indexOf('--') + 1)),
    [
      [':(literal)p1', ':(literal)p2'],
      [':(literal)p3', ':(literal)p4'],
      [':(literal)p5', ':(literal)p6'],
    ],
  );
});

test('a failed first-batch recheck returns the plain hold string and starts no clean', () => {
  const { stage, entries } = sixPathStage();
  stage.onBatchStatus = (current) => {
    current.notIgnored.add(resolve('/t/p1'));
  };
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    error,
    'preserved ignored path ./p1 changed status before cleanup',
  );
  assert.deepEqual(stage.cleanRuns, []);
  assert.equal(stage.present.size, 6);
});

test('a path changed between batches names the removed and the still-present paths', () => {
  const { stage, entries } = sixPathStage();
  // p1..p4 are already preserved and cleaned when p5 changes under batch 3.
  stage.onClean = (_argv, current) => {
    if (current.cleanRuns.length === 2)
      current.fingerprints.set(resolve('/t/p5'), 'changed');
    return null;
  };
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    error,
    `preserved ignored path ./p5 changed contents or identity before cleanup; removed so far: ${JSON.stringify(['./p1', './p2', './p3', './p4'])}; still present: ${JSON.stringify(['./p5', './p6'])}`,
  );
  assert.equal(stage.cleanRuns.length, 2, 'the changed batch is never cleaned');
  assert.deepEqual([...stage.present].sort(), [
    resolve('/t/p5'),
    resolve('/t/p6'),
  ]);
});

test('a path already absent before the run is not reported as removed', () => {
  const stage = fakeCleanStage([resolve('/t/p2'), resolve('/t/p3')]);
  stage.onClean = (_argv, current) => {
    if (current.cleanRuns.length === 1)
      current.fingerprints.set(resolve('/t/p3'), 'changed');
    return null;
  };
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    ['p1', 'p2', 'p3'].map((path) => fakeEntry('.', path)),
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    error,
    `preserved ignored path ./p3 changed contents or identity before cleanup; removed so far: ${JSON.stringify(['./p2'])}; still present: ${JSON.stringify(['./p3'])}`,
  );
});

test('git clean returning not ok after removing some paths names both sets', () => {
  const { stage, entries } = sixPathStage();
  stage.onClean = (argv, current) => {
    current.present.delete(resolve('/t/p1'));
    return {
      ok: false,
      status: 1,
      stdout: '',
      stderr: `boom after ${argv.length - 3}`,
    };
  };
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    error,
    `git clean failed for preserved ignored paths in .: boom after 2; removed so far: ${JSON.stringify(['./p1'])}; still present: ${JSON.stringify(['./p2', './p3', './p4', './p5', './p6'])}`,
  );
  assert.equal(stage.cleanRuns.length, 1, 'later batches are not started');
});

test('a spawn that fails without a status is not assumed to have changed nothing', () => {
  const { stage, entries } = sixPathStage();
  stage.onClean = (_argv, current) => {
    current.present.delete(resolve('/t/p1'));
    return {
      ok: false,
      status: null,
      stdout: '',
      stderr: 'spawnSync git ENOBUFS',
    };
  };
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    error,
    `git clean failed for preserved ignored paths in .: spawnSync git ENOBUFS; removed so far: ${JSON.stringify(['./p1'])}; still present: ${JSON.stringify(['./p2', './p3', './p4', './p5', './p6'])}`,
  );
  assert.equal(stage.cleanRuns.length, 1);
});

test('git clean returning ok with paths remaining names every remaining path', () => {
  const { stage, entries } = sixPathStage();
  stage.onClean = (argv, current) => {
    // Batch 2 leaves both of its paths behind.
    if (current.cleanRuns.length === 2)
      return { ok: true, status: 0, stdout: '', stderr: '' };
    for (const spec of argv.slice(3))
      current.present.delete(
        join(resolve('/t'), spec.replace(':(literal)', '')),
      );

    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    error,
    `preserved ignored path ./p3 remained after cleanup; removed so far: ${JSON.stringify(['./p1', './p2'])}; still present: ${JSON.stringify(['./p3', './p4', './p5', './p6'])}`,
  );
  assert.equal(stage.cleanRuns.length, 2, 'later batches are not started');
});

test('a later run treats already-removed preserved paths as safe and rechecks the rest', () => {
  const { stage, entries } = sixPathStage();
  stage.present.delete(resolve('/t/p1'));
  stage.present.delete(resolve('/t/p2'));
  stage.fingerprints.set(resolve('/t/p4'), 'changed');
  const first = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    first,
    'preserved ignored path ./p4 changed contents or identity before cleanup',
  );
  assert.deepEqual(stage.cleanRuns, []);
  stage.fingerprints.delete(resolve('/t/p4'));
  const second = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(second, null);
  assert.equal(stage.present.size, 0);
});

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

/** True for the errors a filesystem without hard-link or symlink support
 * raises, so a test that needs links can skip instead of failing. */
function linkingUnavailable(error: unknown): boolean {
  return ['EACCES', 'EPERM', 'ENOSYS', 'EOPNOTSUPP', 'EXDEV'].includes(
    (error as NodeJS.ErrnoException).code ?? '',
  );
}

test('a stable fingerprint ignores a removed hard-link sibling and a removed symlink target', {
  // Hard links and symlinks need extra privileges or other semantics on Windows.
  skip: process.platform === 'win32',
}, (context) => {
  const root = mkdtempSync(join(tmpdir(), 'idd-lwr-fp-stable-'));
  try {
    writeFileSync(join(root, 'a.txt'), 'shared\n');
    try {
      linkSync(join(root, 'a.txt'), join(root, 'b.txt'));
      symlinkSync('a.txt', join(root, 'c-link'));
    } catch (error) {
      if (!linkingUnavailable(error)) throw error;
      context.skip('this filesystem does not support hard links or symlinks');
      return;
    }
    const roots = [root];
    const read = (name: string, stable: boolean): string | null =>
      pathFingerprintOnDisk(join(root, name), roots, { stable });
    const fullHardLink = read('b.txt', false);
    const stableHardLink = read('b.txt', true);
    const fullSymlink = read('c-link', false);
    const stableSymlink = read('c-link', true);
    assert.notEqual(stableHardLink, null);
    assert.notEqual(stableSymlink, null);
    // Let the coarse inode clock advance so the sibling's ctime moves.
    sleepSync(30);

    unlinkSync(join(root, 'a.txt'));

    if (read('b.txt', false) === fullHardLink) {
      context.skip('this filesystem does not move the ctime on an unlink');
      return;
    }
    assert.notEqual(
      read('b.txt', false),
      fullHardLink,
      'the full fingerprint sees the sibling removal through the inode ctime',
    );
    assert.notEqual(
      read('c-link', false),
      fullSymlink,
      'the full fingerprint hashes the in-tree target',
    );
    assert.equal(read('b.txt', true), stableHardLink);
    assert.equal(read('c-link', true), stableSymlink);
    writeFileSync(join(root, 'b.txt'), 'edited\n');
    assert.notEqual(
      read('b.txt', true),
      stableHardLink,
      'an edit still changes the stable fingerprint',
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('batched cleanup tolerates a hard link and a symlink target removed by earlier batches', {
  skip: process.platform === 'win32',
}, (context) => {
  const repo = mkdtempSync(join(tmpdir(), 'idd-lwr-batch-links-'));
  const preserve = mkdtempSync(join(tmpdir(), 'idd-lwr-batch-links-preserve-'));
  try {
    initIgnoredFixtureRepo(repo);
    const roots = [repo, join(repo, '.git')];
    writeFileSync(join(repo, 'ignored', 'a.txt'), 'shared\n');
    try {
      linkSync(join(repo, 'ignored', 'a.txt'), join(repo, 'ignored', 'b.txt'));
      symlinkSync('a.txt', join(repo, 'ignored', 'c-link'));
    } catch (error) {
      if (!linkingUnavailable(error)) throw error;
      context.skip('this filesystem does not support hard links or symlinks');
      return;
    }
    const paths = ['ignored/a.txt', 'ignored/b.txt', 'ignored/c-link'];
    mkdirSync(join(preserve, 'ignored'));
    const entries = paths.map((path): IgnoredFileEntry => {
      const copiedTo = join(preserve, path);
      // Copying a symlink with `copyFileSync` writes its target's content,
      // like the materialized backup of an in-tree link.
      copyFileSync(join(repo, path), copiedTo);
      return {
        scope: '.',
        path,
        copiedTo,
        sourceFingerprint: pathFingerprintOnDisk(join(repo, path), roots),
        destinationFingerprint: pathFingerprintOnDisk(copiedTo, roots),
        copyFailed: false,
      };
    });
    sleepSync(30);
    const cleanRuns: string[][] = [];
    const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
      entries,
      repo,
      {
        runGit: (argv, cwd) => {
          if (argv[0] === 'clean') cleanRuns.push(argv);
          return realRunGit(argv, cwd);
        },
        pathExists: (path) => existsSync(path) || isDanglingLink(path),
        readPathFingerprint: (path, sourceRoots, options) =>
          pathFingerprintOnDisk(path, sourceRoots, options),
      },
      // One pathspec per batch: a.txt goes first and takes its hard-link
      // sibling's ctime and the symlink's target with it.
      40,
    );
    assert.equal(error, null);
    assert.equal(cleanRuns.length, 3);
    for (const path of paths) {
      assert.equal(
        existsSync(join(repo, path)) || isDanglingLink(join(repo, path)),
        false,
        path,
      );
    }
  } finally {
    rmSync(repo, { recursive: true, force: true });
    rmSync(preserve, { recursive: true, force: true });
  }
});

test('a preserved path recreated after pass 1 is refused before its batch is cleaned', () => {
  const stage = fakeCleanStage([resolve('/t/p1'), resolve('/t/p2')]);
  // p3 is a preserved path that was already absent when pass 1 ran; it shows
  // up again while the first batch is rechecked.
  stage.onBatchStatus = (current) => {
    current.present.add(resolve('/t/p3'));
  };
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    ['p1', 'p2', 'p3'].map((path) => fakeEntry('.', path)),
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    error,
    `preserved ignored path ./p3 changed contents or identity before cleanup; removed so far: ${JSON.stringify(['./p1', './p2'])}; still present: ${JSON.stringify(['./p3'])}`,
  );
  assert.equal(stage.cleanRuns.length, 1);
  assert.equal(stage.present.has(resolve('/t/p3')), true);
});

test('a path that cannot be read after the clean is not treated as removed', () => {
  const { stage, entries } = sixPathStage();
  stage.onClean = (_argv, current) => {
    current.present.delete(resolve('/t/p1'));
    // After a successful clean p2 cannot be inspected (for example EACCES).
    current.unreadable.add(resolve('/t/p2'));
    return { ok: true, status: 0, stdout: '', stderr: '' };
  };
  const error = cleanPreservedIgnoredFilesBeforeDestructiveRemoval(
    entries,
    resolve('/t'),
    fakeCleanDeps(stage),
    TWO_PER_BATCH,
  );
  assert.equal(
    error,
    `could not confirm the preserved ignored path ./p2 was removed after cleanup; removed so far: ${JSON.stringify(['./p1'])}; still present: ${JSON.stringify(['./p2', './p3', './p4', './p5', './p6'])}`,
  );
  assert.equal(stage.cleanRuns.length, 1, 'later batches are not started');
});

test('statSnapshotsAgree keeps the ctime strict within one read in either mode', () => {
  const stat = (overrides: Record<string, number> = {}): Stats =>
    ({
      dev: 1,
      ino: 2,
      mode: 0o100644,
      size: 10,
      mtimeMs: 1000,
      ctimeMs: 2000,
      ...overrides,
    }) as unknown as Stats;
  for (const stable of [false, true]) {
    assert.equal(statSnapshotsAgree(stat(), stat(), stable), true);
    // A same-length rewrite that restores the mtime moves only the ctime.
    assert.equal(
      statSnapshotsAgree(stat(), stat({ ctimeMs: 2001 }), stable),
      false,
      `ctime must hold across one read (stable ${stable})`,
    );
    assert.equal(
      statSnapshotsAgree(stat(), stat({ mtimeMs: 1001 }), stable),
      false,
    );
    assert.equal(statSnapshotsAgree(stat(), stat({ size: 11 }), stable), false);
  }
});

// ---------------------------------------------------------------------------
// Production git runner output bound (issue #5240)
// ---------------------------------------------------------------------------

test('runLocalGitCommand returns a read above the default 1 MiB output limit in full (issue #5240)', () => {
  // Node's default stdout limit for `execFileSync` is 1 MiB; the status read of
  // a scope with many ignored files prints more. The stub ends on its own: a
  // `process.exit()` right after a large write can drop part of the output.
  const outputBytes = 2 * 1024 * 1024;
  const restore = stubExecutable(
    'git',
    `process.stdout.write('x'.repeat(${outputBytes}));`,
  );
  try {
    const result = runLocalGitCommand(
      [
        'status',
        '--porcelain=v1',
        '-z',
        '--ignored',
        '--untracked-files=all',
        '--ignore-submodules=none',
      ],
      tmpdir(),
    );
    assert.equal(result.ok, true);
    assert.equal(result.status, 0);
    assert.equal(result.stdout.length, outputBytes);
  } finally {
    restore();
  }
});
