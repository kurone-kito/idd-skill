import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import {
  acquireCloneLock,
  releaseCloneLock,
} from '../src/scripts/clone-lock.mts';
import type { RemoteBranchDeleteVerdict } from '../src/scripts/delete-remote-branch.mts';
import {
  claimCheckArgv,
  claimLockCheckArgv,
  createLiveDeps,
  lstatKind,
  parseArgs,
  proofDryRunArgv,
  releasedClaimRoutingArgv,
} from '../src/scripts/f4-worktree-branch-cleanup.mts';
import {
  type F4WorktreeBranchDeps,
  type F4WorktreeBranchInput,
  runF4WorktreeBranchSteps,
  type SpawnedResult,
} from '../src/scripts/f4-worktree-branch-steps.mts';
import type { WindowsAclReader } from '../src/scripts/windows-acl.mts';
import { fixtureEnv } from './test-utils.mts';

// Real-git coverage of the F4 steps 4 to 6 helper (#4370): temporary
// repositories, a local bare origin, and the git refusals the flow classifies.
// The claim check, the proof dry run, the `gh` reads, and the remote branch
// deletion are stubbed, so no test spawns `gh` or reaches GitHub.

const CLAIM = '696739a9-a2be-4b53-9f7f-6fde6c11452e';
const AGENT = 'claude-23c12b20';
const ISSUE = 4370;
const BRANCH = 'issue/4370-feat-merge-gate-f4-worktree-branch';
const IDENTITY = {
  GIT_AUTHOR_NAME: 'f4 fixture',
  GIT_AUTHOR_EMAIL: 'f4@example.invalid',
  GIT_COMMITTER_NAME: 'f4 fixture',
  GIT_COMMITTER_EMAIL: 'f4@example.invalid',
};
const FAKE_MERGE = 'f'.repeat(40);

const tempRoots: string[] = [];
after(() => {
  for (const root of tempRoots) {
    rmSync(root, { recursive: true, force: true });
  }
});

function git(cwd: string, args: string[]): string {
  return execFileSync('git', args, {
    cwd,
    env: { ...fixtureEnv(), ...IDENTITY },
    encoding: 'utf8',
    stdio: 'pipe',
  }).trim();
}

function gitStatus(cwd: string, args: string[]): number {
  try {
    git(cwd, args);
    return 0;
  } catch {
    return 1;
  }
}

function writeAndCommit(repo: string, file: string, text: string): void {
  writeFileSync(join(repo, file), text);
  git(repo, ['add', '--', file]);
  git(repo, ['commit', '-q', '-m', `add ${file}`]);
}

interface Fixture {
  readonly root: string;
  readonly origin: string;
  readonly seed: string;
  readonly primary: string;
  readonly worktree: string;
}

/**
 * A bare origin, a seeded `main`, a primary clone, and the claimed worktree
 * on `BRANCH` created from `main`, as B1 would leave it.
 */
function makeFixture(
  options: { readonly ignoreNodeModules?: boolean } = {},
): Fixture {
  const root = mkdtempSync(join(realpathSync.native(tmpdir()), 'f4-cleanup-'));
  tempRoots.push(root);
  const origin = join(root, 'origin.git');
  const seed = join(root, 'seed');
  const primary = join(root, 'primary');
  const worktree = join(root, 'issue-4370-feat-merge-gate-f4-worktree-branch');
  git(root, ['init', '-q', '--bare', '-b', 'main', origin]);
  git(root, ['clone', '-q', origin, seed]);
  git(seed, ['checkout', '-q', '-b', 'main']);
  writeAndCommit(seed, 'README.md', 'base\n');
  if (options.ignoreNodeModules !== false) {
    writeAndCommit(seed, '.gitignore', 'node_modules/\n');
  }
  git(seed, ['push', '-q', 'origin', 'HEAD:main']);
  git(root, ['clone', '-q', origin, primary]);
  git(primary, ['checkout', '-q', 'main']);
  git(primary, ['worktree', 'add', '-q', '-b', BRANCH, worktree, 'main']);
  return { root, origin, seed, primary, worktree };
}

function tipOf(repo: string, branch: string): string {
  return git(repo, ['rev-parse', `refs/heads/${branch}`]);
}

function preservedPath(
  fx: Fixture,
  stateRoot = join(fx.root, 'state'),
): string {
  return join(stateRoot, 'idd-skill', 'f4-preserved', '4370-20261021T103000Z');
}

function proofStdout(branchTip: string, head: string): string {
  return JSON.stringify({
    verdict: 'proceed',
    reason: 'reusable',
    proof: {
      pr: 1,
      claim: CLAIM,
      branch: BRANCH,
      f2: 'a'.repeat(40),
      branchTip,
      merge: FAKE_MERGE,
      head,
    },
  });
}

const CLAIM_OK = {
  exitCode: 0,
  stdout: JSON.stringify({
    state: 'already_owned',
    action: 'keep',
    reason: 'claim-id-match',
    claim_id_checked: CLAIM,
    active_claim: { agent_id: AGENT, claim_id: CLAIM, branch: BRANCH },
  }),
};

const LOCK_OK = {
  exitCode: 0,
  stdout: JSON.stringify({
    present: true,
    malformed: false,
    holder: { claimId: CLAIM, agentId: AGENT },
  }),
};

/** A fresh routing answer for the worktree: a released or stale lineage. */
function releasedRouteOk(
  worktree: string,
  kind: 'released' | 'stale' = 'released',
): SpawnedResult {
  const lineage = { agent_id: AGENT, claim_id: CLAIM, branch: BRANCH };
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      state: 'local_worktree_occupied',
      action: 'stop',
      reason:
        kind === 'released'
          ? 'released-claim-local-worktree-occupied'
          : 'stale-claim-local-worktree-occupied',
      active_claim: kind === 'stale' ? lineage : null,
      evidence: {
        released_claim: kind === 'released' ? lineage : undefined,
        local_worktree: { status: 'occupied', paths: [worktree], reason: null },
        same_second_contenders: [],
        later_competing_claim: null,
      },
    }),
  };
}

interface RunOptions {
  readonly apply?: boolean;
  readonly branchTip?: string;
  readonly head?: string;
  readonly autoDelete?: boolean;
  readonly worktree?: string;
  readonly primary?: string;
  readonly stateRoot?: string;
  readonly statusAfterMove?: 'dirty' | 'fail';
  readonly renameError?: string;
  readonly beforeRename?: (source: string, destination: string) => void;
  readonly worktreeRemoveError?: boolean;
  /** Fails only the second `git worktree remove` (#5434). */
  readonly secondRemoveError?: boolean;
  /** Fails the rename of the worktree modules/ directory (#5434). */
  readonly modulesRenameError?: string;
  readonly claims?: readonly SpawnedResult[];
  readonly cleanupMode?: 'merged-pr' | 'released-claim';
  readonly attest?: boolean;
  readonly releasedRoute?: SpawnedResult;
}

/**
 * Run the flow with the real git and filesystem, and stubs for everything
 * that would leave the machine. `calls` records every git invocation.
 */
function runCleanup(
  fx: Fixture,
  options: RunOptions = {},
): {
  report: ReturnType<typeof runF4WorktreeBranchSteps>;
  calls: string[][];
  remote: string[];
} {
  const worktree = options.worktree ?? fx.worktree;
  const primary = options.primary ?? fx.primary;
  const tip = options.branchTip ?? tipOf(fx.primary, BRANCH);
  const head = options.head ?? tip;
  const calls: string[][] = [];
  const remote: string[] = [];
  const stateRoot = options.stateRoot ?? join(fx.root, 'state');
  const claims = options.claims ?? [CLAIM_OK];
  let claimIndex = 0;
  let worktreeStatusCount = 0;
  let removeCalls = 0;
  const live = createLiveDeps({
    issueNumber: ISSUE,
    claimId: CLAIM,
    nonce: 'nonce-for-tests',
    agentId: AGENT,
    worktree,
    primaryRoot: primary,
    env: { XDG_STATE_HOME: stateRoot },
    platform: 'linux',
    home: join(fx.root, 'home'),
    now: () => new Date('2026-10-21T10:30:00.000Z'),
  });
  const deps: F4WorktreeBranchDeps = {
    ...live,
    stateRoot,
    now: () => new Date('2026-10-21T10:30:00.000Z'),
    mkdir: (path, mode) => mkdirSync(path, { mode }),
    rename: (source, destination) => {
      if (
        options.renameError !== undefined &&
        destination === preservedPath(fx, stateRoot)
      ) {
        const error = new Error(options.renameError) as NodeJS.ErrnoException;
        error.code = options.renameError;
        throw error;
      }
      if (
        options.modulesRenameError !== undefined &&
        destination.endsWith('-git-modules')
      ) {
        const error = new Error(
          options.modulesRenameError,
        ) as NodeJS.ErrnoException;
        error.code = options.modulesRenameError;
        throw error;
      }
      options.beforeRename?.(source, destination);
      renameSync(source, destination);
    },
    git: (args, cwd) => {
      calls.push([...args]);
      if (args[0] === '-C' && args[2] === 'status') {
        worktreeStatusCount += 1;
        if (worktreeStatusCount === 2 && options.statusAfterMove === 'fail') {
          return { status: 1, stdout: '', stderr: 'injected status failure' };
        }
        if (worktreeStatusCount === 2 && options.statusAfterMove === 'dirty') {
          writeFileSync(
            join(worktree, 'scratch.txt'),
            'arrived after the move\n',
          );
        }
      }
      if (args[0] === 'worktree' && args[1] === 'remove') {
        removeCalls += 1;
        if (options.secondRemoveError && removeCalls === 2) {
          return {
            status: 1,
            stdout: '',
            stderr: 'injected second remove failure',
          };
        }
      }
      if (
        options.worktreeRemoveError &&
        args[0] === 'worktree' &&
        args[1] === 'remove'
      ) {
        return { status: 1, stdout: '', stderr: 'injected remove failure' };
      }
      return live.git(args, cwd);
    },
    assertClaim: () => {
      const claim = claims[Math.min(claimIndex, claims.length - 1)];
      claimIndex += 1;
      return claim ?? CLAIM_OK;
    },
    proofDryRun: () => ({ exitCode: 0, stdout: proofStdout(tip, head) }),
    releasedClaimCheck: () =>
      options.releasedRoute ?? releasedRouteOk(worktree),
    claimLockCheck: () => LOCK_OK,
    prBaseRef: () => 'main',
    deleteBranchOnMerge: () => options.autoDelete ?? true,
    remoteDelete: (mode, branch, sha) => {
      remote.push(`${mode}:${branch}:${sha}`);
      const verdict: RemoteBranchDeleteVerdict = {
        protocolVersion: '1',
        decisionAuthority: 'instructions',
        mode,
        status: 'complete',
        action: mode === 'dry-run' ? 'would-delete' : 'deleted',
        branch,
        expectedSha: sha,
        observedSha: sha,
        detail: 'stubbed',
      };
      return verdict;
    },
  };
  const input: F4WorktreeBranchInput = {
    issueNumber: ISSUE,
    claimId: CLAIM,
    agentId: AGENT,
    worktree,
    primaryRoot: primary,
    apply: options.apply ?? true,
    cleanupMode: options.cleanupMode ?? 'merged-pr',
    attestNoLiveSession: options.attest ?? false,
  };
  return { report: runF4WorktreeBranchSteps(input, deps), calls, remote };
}

test('a dirty untracked file holds dirty-worktree and removes nothing', () => {
  const fx = makeFixture();
  writeFileSync(join(fx.worktree, 'scratch.txt'), 'local\n');
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(fx.worktree, 'scratch.txt')), true);
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(tipOf(fx.primary, BRANCH).length, 40);
});

test('a modified tracked file holds dirty-worktree and keeps the worktree', () => {
  const fx = makeFixture();
  writeFileSync(join(fx.worktree, 'README.md'), 'changed\n');
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(fx.worktree, 'README.md')), true);
});

test('an ignored file holds dirty-worktree, since git would delete it silently', () => {
  const fx = makeFixture();
  writeFileSync(join(fx.worktree, '.gitignore'), 'build/\n');
  git(fx.worktree, ['add', '--', '.gitignore']);
  git(fx.worktree, ['commit', '-q', '-m', 'ignore build']);
  mkdirSync(join(fx.worktree, 'build'));
  writeFileSync(join(fx.worktree, 'build', 'out.bin'), 'x');
  const { report } = runCleanup(fx, { branchTip: tipOf(fx.worktree, BRANCH) });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(fx.worktree, 'build', 'out.bin')), true);
});

test('a lone ignored node_modules directory moves privately before removal', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot, { mode: 0o777 });
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'preserve me\n');
  const destination = preservedPath(fx, stateRoot);

  const { report } = runCleanup(fx, { stateRoot });

  assert.equal(report.status, 'complete');
  assert.equal(existsSync(fx.worktree), false);
  assert.equal(
    existsSync(
      join(
        fx.primary,
        '.git',
        'worktrees',
        'issue-4370-feat-merge-gate-f4-worktree-branch',
      ),
    ),
    false,
  );
  assert.equal(
    readFileSync(join(destination, 'keep.txt'), 'utf8'),
    'preserve me\n',
  );
  for (const path of [
    stateRoot,
    join(stateRoot, 'idd-skill'),
    join(stateRoot, 'idd-skill', 'f4-preserved'),
    destination,
  ]) {
    assert.equal(statSync(path).mode & 0o777, 0o700, path);
  }
  assert.equal(
    report.steps.find((step) => step.step === 'step-5')?.detail,
    `node_modules/ was preserved at ${destination}`,
  );
});

test('a dry run validates and reports the node_modules destination without changing it', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot, { mode: 0o755 });
  chmodSync(stateRoot, 0o755);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'preserve me\n');
  const destination = preservedPath(fx, stateRoot);

  const { report } = runCleanup(fx, { apply: false, stateRoot });

  assert.equal(report.status, 'dry-run');
  assert.match(
    report.steps.find((step) => step.step === 'step-5')?.detail ?? '',
    new RegExp(destination),
  );
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
  assert.equal(existsSync(destination), false);
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
  assert.equal(statSync(stateRoot).mode & 0o777, 0o755);
  assert.equal(existsSync(fx.worktree), true);
});

test('node_modules and another dirty path remain in the worktree', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  writeFileSync(join(fx.worktree, 'scratch.txt'), 'keep too\n');
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
  assert.equal(existsSync(join(fx.worktree, 'scratch.txt')), true);
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('an unignored node_modules directory keeps the dirty-worktree hold', () => {
  const fx = makeFixture({ ignoreNodeModules: false });
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('a symlinked node_modules path keeps its target and the worktree', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  const outside = join(fx.root, 'outside-node-modules');
  mkdirSync(stateRoot);
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'keep\n');
  symlinkSync(outside, join(fx.worktree, 'node_modules'));
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'keep\n');
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('a source-path symlink race is quarantined and held before preservation', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  const outside = join(fx.root, 'outside-node-modules');
  const nodeModules = join(fx.worktree, 'node_modules');
  const displaced = join(fx.root, 'node_modules-before-race');
  mkdirSync(stateRoot);
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'outside data\n');
  mkdirSync(nodeModules);
  writeFileSync(join(nodeModules, 'keep.txt'), 'original data\n');
  const destination = preservedPath(fx, stateRoot);
  let staging = '';

  const { report } = runCleanup(fx, {
    stateRoot,
    beforeRename: (source, target) => {
      if (source === nodeModules) {
        staging = target;
        renameSync(source, displaced);
        symlinkSync(outside, source);
      }
    },
  });

  assert.equal(report.reason, 'dirty-worktree');
  assert.match(report.steps.at(-1)?.detail ?? '', /source identity changed/u);
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /retained because it is not a real directory/u,
  );
  assert.equal(existsSync(fx.worktree), true);
  assert.throws(() => lstatSync(nodeModules), { code: 'ENOENT' });
  assert.equal(lstatSync(staging).isSymbolicLink(), true);
  assert.equal(readlinkSync(staging), outside);
  assert.equal(
    readFileSync(join(outside, 'keep.txt'), 'utf8'),
    'outside data\n',
  );
  assert.equal(
    readFileSync(join(displaced, 'keep.txt'), 'utf8'),
    'original data\n',
  );
  assert.equal(existsSync(staging), true);
  assert.equal(existsSync(destination), false);
});

test('a file named node_modules does not match the directory-only status shape', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  writeFileSync(join(fx.worktree, 'node_modules'), 'keep\n');
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(
    readFileSync(join(fx.worktree, 'node_modules'), 'utf8'),
    'keep\n',
  );
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('a populated submodule inside lone node_modules holds before any move', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  const sub = join(fx.root, 'lib-source');
  mkdirSync(stateRoot);
  mkdirSync(sub);
  git(sub, ['init', '-q', '-b', 'main']);
  writeAndCommit(sub, 'lib.txt', 'lib\n');
  git(fx.worktree, [
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    '--force',
    sub,
    'node_modules/vendor',
  ]);
  git(fx.worktree, ['commit', '-q', '-m', 'add submodule under node_modules']);
  const { report } = runCleanup(fx, {
    stateRoot,
    branchTip: tipOf(fx.worktree, BRANCH),
  });
  assert.equal(report.reason, 'submodule-worktree');
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'vendor')), true);
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('a tracked symlink outside the worktree holds before moving node_modules', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  const outside = join(fx.root, 'outside');
  mkdirSync(stateRoot);
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'outside\n');
  symlinkSync(outside, join(fx.worktree, 'escape'));
  git(fx.worktree, ['add', '--', 'escape']);
  git(fx.worktree, ['commit', '-q', '-m', 'track escape']);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'inside\n');
  const { report } = runCleanup(fx, {
    stateRoot,
    branchTip: tipOf(fx.worktree, BRANCH),
  });
  assert.equal(report.reason, 'symlink-path');
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
  assert.equal(readFileSync(join(outside, 'keep.txt'), 'utf8'), 'outside\n');
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('a skip-worktree entry keeps its hold before moving node_modules', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'inside\n');
  git(fx.worktree, ['update-index', '--skip-worktree', '--', 'README.md']);
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('an existing timestamp destination is left intact', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  const destination = preservedPath(fx, stateRoot);
  mkdirSync(destination, { recursive: true });
  writeFileSync(join(destination, 'existing.txt'), 'do not overwrite\n');
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(
    readFileSync(join(destination, 'existing.txt'), 'utf8'),
    'do not overwrite\n',
  );
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
});

test('a cross-filesystem preservation failure restores the staged directory', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const destination = preservedPath(fx, stateRoot);
  let staging = '';
  const { report, calls } = runCleanup(fx, {
    stateRoot,
    renameError: 'EXDEV',
    beforeRename: (source, target) => {
      if (source === join(fx.worktree, 'node_modules')) staging = target;
    },
  });
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(report.steps.at(-1)?.detail ?? '', /did not move node_modules/);
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
  assert.equal(existsSync(destination), false);
  assert.notEqual(staging, '');
  assert.equal(existsSync(staging), false);
  assert.match(report.steps.at(-1)?.detail ?? '', /EXDEV.*restored to/u);
  assert.equal(
    readFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'utf8'),
    'keep\n',
  );
  assert.equal(
    calls.some((args) => args[0] === 'worktree' && args[1] === 'remove'),
    false,
  );
  assert.equal(existsSync(fx.worktree), true);
});

for (const component of ['idd-skill', 'idd-skill/f4-preserved']) {
  test(`a symlink replacement of preservation parent ${component} holds without moving outside state`, () => {
    const fx = makeFixture();
    const stateRoot = join(fx.root, 'state');
    const outside = join(fx.root, 'outside-state');
    mkdirSync(stateRoot);
    mkdirSync(outside, { mode: 0o700 });
    const nodeModules = join(fx.worktree, 'node_modules');
    mkdirSync(nodeModules);
    writeFileSync(join(nodeModules, 'keep.txt'), 'original data\n');
    const parent = join(stateRoot, component);
    const { report, calls } = runCleanup(fx, {
      stateRoot,
      beforeRename: (source) => {
        if (source === nodeModules) {
          renameSync(parent, `${parent}-original`);
          symlinkSync(outside, parent, 'dir');
        }
      },
    });
    assert.equal(report.reason, 'dirty-worktree');
    assert.match(
      report.steps.at(-1)?.detail ?? '',
      /destination parent .* changed after inspection/u,
    );
    assert.equal(
      readFileSync(join(nodeModules, 'keep.txt'), 'utf8'),
      'original data\n',
    );
    assert.deepEqual(readdirSync(outside), []);
    assert.equal(
      calls.some((args) => args[0] === 'worktree' && args[1] === 'remove'),
      false,
    );
  });
}

test('a state-root symlink to a permissive directory refuses preservation', () => {
  const fx = makeFixture();
  const stateTarget = join(fx.root, 'shared-state');
  const stateLink = join(fx.root, 'state-link');
  mkdirSync(stateTarget, { mode: 0o755 });
  chmodSync(stateTarget, 0o755);
  symlinkSync(stateTarget, stateLink);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');

  const { report } = runCleanup(fx, { stateRoot: stateLink });

  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(stateTarget, 'idd-skill')), false);
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
});

test('status output after the move holds and reports the preserved destination', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const destination = preservedPath(fx, stateRoot);
  const { report } = runCleanup(fx, { stateRoot, statusAfterMove: 'dirty' });
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(report.steps.at(-1)?.detail ?? '', new RegExp(destination));
  assert.equal(existsSync(join(destination, 'keep.txt')), true);
  assert.equal(existsSync(fx.worktree), true);
});

test('the pre-removal claim check holds before moving node_modules', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  const lost = {
    exitCode: 0,
    stdout: JSON.stringify({ state: 'disputed', action: 'stop' }),
  };
  const { report } = runCleanup(fx, {
    stateRoot,
    claims: [CLAIM_OK, CLAIM_OK, lost],
  });
  assert.equal(report.reason, 'claim-lost');
  assert.equal(existsSync(join(fx.worktree, 'node_modules')), true);
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('a status failure after the move keeps the worktree and reports the destination', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const destination = preservedPath(fx, stateRoot);
  const { report } = runCleanup(fx, { stateRoot, statusAfterMove: 'fail' });
  assert.equal(report.reason, 'inconsistent-worktree-state');
  assert.match(report.steps.at(-1)?.detail ?? '', new RegExp(destination));
  assert.equal(existsSync(join(destination, 'keep.txt')), true);
  assert.equal(existsSync(fx.worktree), true);
});

test('a refused worktree removal retains the moved directory and reports its path', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const destination = preservedPath(fx, stateRoot);
  const { report } = runCleanup(fx, { stateRoot, worktreeRemoveError: true });
  assert.equal(report.status, 'failed');
  assert.match(
    report.steps.find((step) => step.step === 'step-5')?.detail ?? '',
    new RegExp(destination),
  );
  assert.equal(existsSync(join(destination, 'keep.txt')), true);
  assert.equal(existsSync(fx.worktree), true);
});

test('a missing state root holds without creating it', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'missing-state');
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(stateRoot), false);
  assert.equal(existsSync(join(fx.worktree, 'node_modules')), true);
});

test('a destination inside the primary checkout holds without creating it', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.primary, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
  assert.equal(existsSync(join(fx.worktree, 'node_modules')), true);
});

test('a state-root symlink resolving inside the primary checkout holds', () => {
  const fx = makeFixture();
  const inside = join(fx.primary, 'linked-state');
  const stateLink = join(fx.root, 'state-link');
  mkdirSync(inside);
  symlinkSync(inside, stateLink);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const { report } = runCleanup(fx, { stateRoot: stateLink });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(inside, 'idd-skill')), false);
  assert.equal(existsSync(join(fx.worktree, 'node_modules')), true);
});

test('an external state-root symlink is used without following destination components', () => {
  const fx = makeFixture();
  const actualRoot = join(fx.root, 'external-state');
  const stateLink = join(fx.root, 'state-link');
  mkdirSync(actualRoot, { mode: 0o700 });
  chmodSync(actualRoot, 0o700);
  symlinkSync(actualRoot, stateLink);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const destination = preservedPath(fx, actualRoot);
  const { report } = runCleanup(fx, { stateRoot: stateLink });
  assert.equal(report.status, 'complete');
  assert.equal(
    readFileSync(
      join(
        actualRoot,
        'idd-skill',
        'f4-preserved',
        '4370-20261021T103000Z',
        'keep.txt',
      ),
      'utf8',
    ),
    'keep\n',
  );
  assert.equal(
    report.steps.find((step) => step.step === 'step-5')?.detail,
    `node_modules/ was preserved at ${destination}`,
  );
});

test('a dry run refuses a symlinked idd-skill destination component', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  const outside = join(fx.root, 'outside-state');
  mkdirSync(stateRoot);
  mkdirSync(outside);
  symlinkSync(outside, join(stateRoot, 'idd-skill'));
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const { report } = runCleanup(fx, { apply: false, stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(outside, 'f4-preserved')), false);
  assert.equal(existsSync(join(fx.worktree, 'node_modules')), true);
});

test('an applied run refuses a symlinked f4-preserved destination component', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  const outside = join(fx.root, 'outside-state');
  mkdirSync(stateRoot);
  mkdirSync(outside);
  mkdirSync(join(stateRoot, 'idd-skill'));
  symlinkSync(outside, join(stateRoot, 'idd-skill', 'f4-preserved'));
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(outside, '4370-20261021T103000Z')), false);
  assert.equal(existsSync(join(fx.worktree, 'node_modules', 'keep.txt')), true);
});

test('a state root inside another registered worktree holds', () => {
  const fx = makeFixture();
  const other = join(fx.root, 'other-worktree');
  git(fx.primary, ['worktree', 'add', '-q', '-b', 'test-other', other, 'main']);
  const stateRoot = join(other, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
  assert.equal(existsSync(join(fx.worktree, 'node_modules')), true);
  assert.equal(existsSync(other), true);
});

test('a registered worktree inside node_modules prevents moving it', () => {
  const fx = makeFixture();
  const nested = join(fx.worktree, 'node_modules', 'nested');
  mkdirSync(join(fx.worktree, 'node_modules'));
  git(fx.primary, [
    'worktree',
    'add',
    '-q',
    '-b',
    'test-nested',
    nested,
    'main',
  ]);
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(report.steps.at(-1)?.detail ?? '', new RegExp(nested));
  assert.match(report.steps.at(-1)?.detail ?? '', /did not move node_modules/);
  assert.equal(existsSync(nested), true);
  assert.equal(existsSync(join(fx.worktree, 'node_modules')), true);
});

test('a nested ignored node_modules path keeps the current hold', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot);
  mkdirSync(join(fx.worktree, 'packages', 'a', 'node_modules'), {
    recursive: true,
  });
  writeFileSync(
    join(fx.worktree, 'packages', 'a', 'node_modules', 'keep.txt'),
    'keep\n',
  );
  const { report } = runCleanup(fx, { stateRoot });
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(
    existsSync(join(fx.worktree, 'packages', 'a', 'node_modules', 'keep.txt')),
    true,
  );
  assert.equal(existsSync(join(stateRoot, 'idd-skill')), false);
});

test('a populated submodule holds submodule-worktree and keeps the worktree', () => {
  const fx = makeFixture();
  const sub = join(fx.root, 'lib-source');
  mkdirSync(sub);
  git(sub, ['init', '-q', '-b', 'main']);
  writeAndCommit(sub, 'lib.txt', 'lib\n');
  git(fx.worktree, [
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    sub,
    'vendor/lib',
  ]);
  git(fx.worktree, ['commit', '-q', '-m', 'add submodule']);
  const { report } = runCleanup(fx, { branchTip: tipOf(fx.worktree, BRANCH) });
  assert.equal(report.reason, 'submodule-worktree');
  assert.equal(existsSync(fx.worktree), true);
});

test('a symlink at the worktree path holds before any git call touches it', () => {
  const fx = makeFixture();
  const link = join(fx.root, 'link-to-worktree');
  symlinkSync(fx.worktree, link);
  const { report, calls } = runCleanup(fx, { worktree: link });
  assert.equal(report.reason, 'symlink-path');
  assert.equal(
    calls.some((args) => args.some((arg) => arg.includes(link))),
    false,
    'no git call names the symlinked path',
  );
  assert.equal(existsSync(fx.worktree), true);
});

test('a tracked symlink to a directory outside the worktree is left untouched', () => {
  const fx = makeFixture();
  const outside = join(fx.root, 'outside');
  mkdirSync(outside);
  writeFileSync(join(outside, 'keep.txt'), 'do not touch\n');
  symlinkSync(outside, join(fx.worktree, 'escape'));
  git(fx.worktree, ['add', '--', 'escape']);
  git(fx.worktree, ['commit', '-q', '-m', 'track escape']);
  const { report } = runCleanup(fx, { branchTip: tipOf(fx.worktree, BRANCH) });
  assert.equal(report.reason, 'symlink-path');
  assert.equal(
    readFileSync(join(outside, 'keep.txt'), 'utf8'),
    'do not touch\n',
  );
  assert.equal(existsSync(fx.worktree), true);
});

test('a tracked symlink that stays inside the worktree does not hold', () => {
  const fx = makeFixture();
  symlinkSync('README.md', join(fx.worktree, 'alias'));
  git(fx.worktree, ['add', '--', 'alias']);
  git(fx.worktree, ['commit', '-q', '-m', 'track alias']);
  const { report } = runCleanup(fx, { branchTip: tipOf(fx.worktree, BRANCH) });
  assert.equal(report.status, 'complete');
});

test('a skip-worktree file with local changes holds dirty-worktree', () => {
  const fx = makeFixture();
  writeFileSync(join(fx.worktree, 'README.md'), 'hidden change\n');
  git(fx.worktree, ['update-index', '--skip-worktree', '--', 'README.md']);
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(
    readFileSync(join(fx.worktree, 'README.md'), 'utf8'),
    'hidden change\n',
  );
});

test('a switch never overwrites an ignored file that the development branch tracks', () => {
  const fx = makeFixture();
  // The development branch gains a tracked ign.txt upstream.
  writeFileSync(join(fx.seed, 'ign.txt'), 'tracked upstream\n');
  git(fx.seed, ['add', '--', 'ign.txt']);
  git(fx.seed, ['commit', '-q', '-m', 'track ign.txt']);
  git(fx.seed, ['push', '-q', 'origin', 'HEAD:main']);
  // The local development branch must track the file, so the switch is the
  // step that would overwrite it. The scratch branch predates the file.
  git(fx.primary, ['pull', '-q', '--ff-only', 'origin', 'main']);
  git(fx.primary, ['switch', '-q', '-c', 'scratch', 'HEAD~1']);
  writeFileSync(join(fx.primary, '.git', 'info', 'exclude'), 'ign.txt\n');
  writeFileSync(join(fx.primary, 'ign.txt'), 'local ignored\n');
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'primary-ignored-overwrite');
  assert.equal(
    readFileSync(join(fx.primary, 'ign.txt'), 'utf8'),
    'local ignored\n',
  );
  assert.equal(existsSync(fx.worktree), true);
});

test('a symlink chain that climbs out of the worktree holds symlink-path', () => {
  const fx = makeFixture();
  symlinkSync('.', join(fx.worktree, 'q'));
  mkdirSync(join(fx.worktree, 'p'));
  symlinkSync('../q/..', join(fx.worktree, 'p', 's'));
  git(fx.worktree, ['add', '--', 'q', 'p/s']);
  git(fx.worktree, ['commit', '-q', '-m', 'track a climbing symlink chain']);
  const { report } = runCleanup(fx, { branchTip: tipOf(fx.worktree, BRANCH) });
  assert.equal(report.reason, 'symlink-path');
  assert.equal(existsSync(fx.worktree), true);
});

test('the real-git flow removes the worktree and branch, and fast-forwards the primary', () => {
  const fx = makeFixture();
  const other = join(fx.root, 'issue-9999-other');
  git(fx.primary, [
    'worktree',
    'add',
    '-q',
    '-b',
    'issue/9999-other',
    other,
    'main',
  ]);
  writeAndCommit(fx.seed, 'next.txt', 'next\n');
  git(fx.seed, ['push', '-q', 'origin', 'HEAD:main']);
  const { report, calls } = runCleanup(fx);
  assert.equal(report.status, 'complete');
  assert.equal(
    calls.some((args) => args.includes('--force')),
    false,
    'no git call carries --force',
  );
  assert.equal(existsSync(fx.worktree), false);
  assert.equal(
    gitStatus(fx.primary, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${BRANCH}`,
    ]),
    1,
  );
  assert.equal(
    git(fx.primary, ['rev-parse', 'HEAD']),
    git(fx.primary, ['rev-parse', 'origin/main']),
    'the primary fast-forwarded to origin/main',
  );
  assert.equal(existsSync(other), true, 'an unrelated worktree is untouched');
  assert.equal(
    gitStatus(fx.primary, [
      'rev-parse',
      '--verify',
      '--quiet',
      'refs/heads/issue/9999-other',
    ]),
    0,
  );
});

test('a dry run changes neither the primary nor the worktree', () => {
  const fx = makeFixture();
  writeAndCommit(fx.seed, 'next.txt', 'next\n');
  git(fx.seed, ['push', '-q', 'origin', 'HEAD:main']);
  const before = git(fx.primary, ['rev-parse', 'HEAD']);
  const { report, calls } = runCleanup(fx, { apply: false });
  assert.equal(report.status, 'dry-run');
  assert.equal(git(fx.primary, ['rev-parse', 'HEAD']), before);
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(
    calls.some((args) => args[0] === 'worktree' && args[1] === 'remove'),
    false,
  );
});

test('a diverged primary holds development-branch-diverged', () => {
  const fx = makeFixture();
  writeAndCommit(fx.primary, 'local.txt', 'local\n');
  writeAndCommit(fx.seed, 'upstream.txt', 'upstream\n');
  git(fx.seed, ['push', '-q', 'origin', 'HEAD:main']);
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'development-branch-diverged');
  assert.equal(existsSync(fx.worktree), true);
});

test('a dirty tracked file that the merge overwrites holds primary-worktree-dirty', () => {
  const fx = makeFixture();
  writeFileSync(join(fx.primary, 'README.md'), 'mine\n');
  writeAndCommit(fx.seed, 'README.md', 'upstream\n');
  git(fx.seed, ['push', '-q', 'origin', 'HEAD:main']);
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'primary-worktree-dirty');
});

test('an ignored file the merge would overwrite holds primary-ignored-overwrite', () => {
  const fx = makeFixture();
  writeFileSync(join(fx.primary, '.gitignore'), 'ign.txt\n');
  writeFileSync(join(fx.primary, 'ign.txt'), 'local ignored\n');
  git(fx.primary, ['add', '--', '.gitignore']);
  git(fx.primary, ['commit', '-q', '-m', 'ignore ign.txt']);
  git(fx.primary, ['push', '-q', 'origin', 'HEAD:main']);
  git(fx.seed, ['pull', '-q', 'origin', 'main']);
  // The seed's .gitignore ignores ign.txt too, so the upstream copy is forced in.
  writeFileSync(join(fx.seed, 'ign.txt'), 'tracked upstream\n');
  git(fx.seed, ['add', '-f', '--', 'ign.txt']);
  git(fx.seed, ['commit', '-q', '-m', 'track ign.txt upstream']);
  git(fx.seed, ['push', '-q', 'origin', 'HEAD:main']);
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'primary-ignored-overwrite');
  assert.equal(
    readFileSync(join(fx.primary, 'ign.txt'), 'utf8'),
    'local ignored\n',
  );
});

test('a development branch checked out in another worktree holds development-branch-in-use', () => {
  const fx = makeFixture();
  const holder = join(fx.root, 'holder');
  // The primary moves off main onto a scratch branch, so a second worktree
  // can hold main, which is the development branch the flow must switch to.
  git(fx.primary, ['switch', '-q', '-c', 'scratch']);
  git(fx.primary, ['worktree', 'add', '-q', holder, 'main']);
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'development-branch-in-use');
  assert.match(
    report.steps.find((entry) => entry.step === 'step-4')?.detail ?? '',
    /holder/u,
  );
});

test('a refused branch delete keeps the branch when the tip equals the proof head', () => {
  const fx = makeFixture();
  writeAndCommit(fx.worktree, 'feature.txt', 'feature\n');
  const tip = tipOf(fx.worktree, BRANCH);
  const { report } = runCleanup(fx, { branchTip: tip, head: tip });
  assert.equal(report.status, 'complete');
  assert.equal(
    gitStatus(fx.primary, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${BRANCH}`,
    ]),
    0,
  );
});

test('a refused branch delete with another head holds local-branch-unmerged-commits', () => {
  const fx = makeFixture();
  writeAndCommit(fx.worktree, 'feature.txt', 'feature\n');
  const tip = tipOf(fx.worktree, BRANCH);
  const { report } = runCleanup(fx, { branchTip: tip, head: 'e'.repeat(40) });
  assert.equal(report.reason, 'local-branch-unmerged-commits');
});

test('both absent skips the removal and deletes only the merged branch', () => {
  const fx = makeFixture();
  git(fx.primary, ['worktree', 'remove', fx.worktree]);
  const { report, calls } = runCleanup(fx);
  assert.equal(report.status, 'complete');
  assert.equal(
    calls.some((args) => args[0] === 'worktree' && args[1] === 'remove'),
    false,
  );
  assert.equal(
    gitStatus(fx.primary, [
      'rev-parse',
      '--verify',
      '--quiet',
      `refs/heads/${BRANCH}`,
    ]),
    1,
  );
});

test('lstatKind reads a symlink without following it', () => {
  const fx = makeFixture();
  const link = join(fx.root, 'probe-link');
  symlinkSync(fx.worktree, link);
  assert.equal(lstatKind(link), 'symlink');
  assert.equal(lstatKind(fx.worktree), 'directory');
  assert.equal(lstatKind(join(fx.root, 'missing')), 'absent');
  assert.equal(lstatSync(link).isSymbolicLink(), true);
});

test('the proof dry run never carries --apply, so the helper never posts a proof', () => {
  const argv = proofDryRunArgv(
    { issueNumber: ISSUE, claimId: CLAIM, agentId: AGENT },
    '/work/wt',
    '/root',
  );
  assert.equal(argv.includes('--apply'), false);
  assert.deepEqual(argv.slice(1, 9), [
    '--type',
    'f4-head-proof',
    '--target',
    'issue',
    String(ISSUE),
    '--agent-id',
    AGENT,
    '--claim-id',
  ]);
});

test('the claim check asserts with the nonce and the claimed worktree', () => {
  const argv = claimCheckArgv(
    { issueNumber: ISSUE, claimId: CLAIM, nonce: 'nonce-x', agentId: AGENT },
    '/work/wt',
    'owner',
    'repo',
    '/root',
  );
  assert.deepEqual(argv, [
    '/root/scripts/resume-claim-routing.mjs',
    '--issue',
    String(ISSUE),
    '--assert',
    '--claim-id',
    CLAIM,
    '--nonce',
    'nonce-x',
    '--agent-id',
    AGENT,
    '--worktree',
    '/work/wt',
    '--owner',
    'owner',
    '--repo',
    'repo',
  ]);
});

test('released cleanup reads fresh routing and the worktree-local lock', () => {
  assert.deepEqual(releasedClaimRoutingArgv(ISSUE, 'owner', 'repo', '/root'), [
    '/root/scripts/resume-claim-routing.mjs',
    '--issue',
    String(ISSUE),
    '--owner',
    'owner',
    '--repo',
    'repo',
  ]);
  assert.deepEqual(claimLockCheckArgv('/work/wt', '/root'), [
    '/root/scripts/claim-lock.mjs',
    '--check',
    '--worktree',
    '/work/wt',
  ]);
});

test('parseArgs takes the flags and refuses a relative worktree, a bad issue, or no nonce', () => {
  const base = [
    '--issue',
    String(ISSUE),
    '--claim-id',
    CLAIM,
    '--nonce',
    'n',
    '--agent-id',
    AGENT,
    '--worktree',
    '/work/wt',
  ];
  assert.equal(parseArgs(base).apply, false);
  assert.equal(parseArgs([...base, '--apply']).apply, true);
  assert.equal(parseArgs(base).cleanupMode, 'merged-pr');
  assert.equal(parseArgs(['--help']).help, true);
  assert.throws(() =>
    parseArgs([
      '--issue',
      String(ISSUE),
      '--claim-id',
      CLAIM,
      '--nonce',
      'n',
      '--agent-id',
      AGENT,
      '--worktree',
      'relative/wt',
    ]),
  );
  assert.throws(() =>
    parseArgs([
      '--issue',
      '0',
      '--claim-id',
      CLAIM,
      '--nonce',
      'n',
      '--agent-id',
      AGENT,
      '--worktree',
      '/work/wt',
    ]),
  );
  assert.throws(() =>
    parseArgs([
      '--issue',
      String(ISSUE),
      '--claim-id',
      CLAIM,
      '--agent-id',
      AGENT,
      '--worktree',
      '/work/wt',
    ]),
  );
});

test('released cleanup requires explicit attestation only for apply', () => {
  const base = [
    '--issue',
    String(ISSUE),
    '--claim-id',
    CLAIM,
    '--agent-id',
    AGENT,
    '--worktree',
    '/work/wt',
    '--released-claim',
  ];
  assert.equal(parseArgs(base).cleanupMode, 'released-claim');
  assert.equal(parseArgs(base).attestNoLiveSession, false);
  assert.throws(
    () => parseArgs([...base, '--apply']),
    /requires --attest-no-live-session/u,
  );
  const applied = parseArgs([...base, '--attest-no-live-session', '--apply']);
  assert.equal(applied.apply, true);
  assert.equal(applied.attestNoLiveSession, true);
  assert.throws(
    () =>
      parseArgs([
        '--issue',
        String(ISSUE),
        '--claim-id',
        CLAIM,
        '--agent-id',
        AGENT,
        '--worktree',
        '/work/wt',
        '--nonce',
        'nonce-for-tests',
        '--attest-no-live-session',
      ]),
    /requires --released-claim/u,
  );
});

test('production wiring resolves platform state roots for preserved node_modules', () => {
  const base = {
    issueNumber: ISSUE,
    claimId: CLAIM,
    nonce: 'nonce-for-tests',
    agentId: AGENT,
    worktree: '/tmp/issue-worktree',
    primaryRoot: process.cwd(),
  };
  assert.equal(
    createLiveDeps({
      ...base,
      env: { XDG_STATE_HOME: '/var/test-state' },
      platform: 'linux',
      home: '/home/test-user',
    }).stateRoot,
    '/var/test-state',
  );
  assert.equal(
    createLiveDeps({
      ...base,
      env: { XDG_STATE_HOME: 'relative-state' },
      platform: 'linux',
      home: '/home/test-user',
    }).stateRoot,
    '/home/test-user/.local/state',
  );
  assert.equal(
    createLiveDeps({
      ...base,
      env: { LOCALAPPDATA: 'D:\\User State' },
      platform: 'win32',
      home: 'C:\\Users\\test-user',
    }).stateRoot,
    'D:\\User State',
  );
  assert.equal(
    createLiveDeps({
      ...base,
      env: { LOCALAPPDATA: 'relative-state' },
      platform: 'win32',
      home: 'C:\\Users\\test-user',
    }).stateRoot,
    'C:\\Users\\test-user\\AppData\\Local',
  );
});

test('production wiring verifies Windows source and state-root ACLs', () => {
  const fx = makeFixture();
  const source = join(fx.root, 'node_modules');
  mkdirSync(source);
  const currentSid = 'S-1-5-21-1-2-3-1001';
  const base = {
    issueNumber: ISSUE,
    claimId: CLAIM,
    nonce: 'nonce-for-tests',
    agentId: AGENT,
    worktree: '/tmp/issue-worktree',
    primaryRoot: process.cwd(),
    env: { LOCALAPPDATA: fx.root },
    platform: 'win32' as const,
  };
  const aclReader: WindowsAclReader = () => ({
    kind: 'entries',
    currentSid,
    entries: [
      { sid: currentSid, allow: true },
      { sid: 'S-1-5-18', allow: true },
    ],
  });
  const permissiveAclReader: WindowsAclReader = () => ({
    kind: 'entries',
    currentSid,
    entries: [
      { sid: currentSid, allow: true },
      { sid: 'S-1-1-0', allow: true },
    ],
  });

  assert.equal(
    createLiveDeps({
      ...base,
      windowsAclReader: aclReader,
    }).inspectDirectoryPrivacy(fx.root),
    'private',
  );
  assert.equal(
    createLiveDeps({
      ...base,
      windowsAclReader: aclReader,
    }).inspectDirectoryPrivacy(source),
    'private',
  );
  assert.equal(
    createLiveDeps({
      ...base,
      windowsAclReader: permissiveAclReader,
    }).inspectDirectoryPrivacy(fx.root),
    'unsafe',
  );
  assert.equal(
    createLiveDeps({
      ...base,
      windowsAclReader: permissiveAclReader,
    }).inspectDirectoryPrivacy(source),
    'unsafe',
  );
});

test('the clone lock is released after a run that holds at step 5', () => {
  const fx = makeFixture();
  writeFileSync(join(fx.worktree, 'scratch.txt'), 'local\n');
  const { report } = runCleanup(fx);
  assert.equal(report.reason, 'dirty-worktree');
  const handle = acquireCloneLock(fx.primary, 'release-probe', 5000);
  releaseCloneLock(handle);
});

const isWorktreeRemove = (call: readonly string[]): boolean =>
  call.includes('worktree') && call.includes('remove');
const isBranchDelete = (call: readonly string[]): boolean =>
  call.includes('branch') && call.includes('-d') && call.includes(BRANCH);

test('released cleanup removes a stale eligible worktree and its local branch', () => {
  const fx = makeFixture();
  const { report, calls } = runCleanup(fx, {
    cleanupMode: 'released-claim',
    attest: true,
    releasedRoute: releasedRouteOk(fx.worktree, 'stale'),
  });

  assert.equal(report.status, 'complete');
  assert.equal(report.cleanupMode, 'released-claim');
  assert.equal(existsSync(fx.worktree), false);
  assert.equal(
    existsSync(join(fx.primary, '.git', 'refs', 'heads', BRANCH)),
    false,
  );
  assert.equal(calls.some(isWorktreeRemove), true);
  assert.equal(calls.some(isBranchDelete), true);
  assert.equal(
    calls.some((call) => call.includes('--force') || call.includes('-D')),
    false,
  );
});

test('released cleanup lists the preserved node_modules destination before removal', () => {
  const fx = makeFixture();
  const stateRoot = join(fx.root, 'state');
  mkdirSync(stateRoot, { mode: 0o777 });
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'preserve me\n');
  const destination = preservedPath(fx, stateRoot);

  const { report } = runCleanup(fx, {
    stateRoot,
    cleanupMode: 'released-claim',
    attest: true,
    releasedRoute: releasedRouteOk(fx.worktree),
  });

  assert.equal(report.status, 'complete');
  assert.equal(existsSync(fx.worktree), false);
  assert.equal(
    readFileSync(join(destination, 'keep.txt'), 'utf8'),
    'preserve me\n',
  );
  assert.match(
    report.steps.find((step) => step.step === 'preserve')?.detail ?? '',
    new RegExp(destination.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&'), 'u'),
  );
});

test('released cleanup keeps the worktree and node_modules when the state root is unsafe', () => {
  const fx = makeFixture();
  const stateTarget = join(fx.root, 'shared-state');
  const stateLink = join(fx.root, 'state-link');
  mkdirSync(stateTarget, { mode: 0o755 });
  chmodSync(stateTarget, 0o755);
  symlinkSync(stateTarget, stateLink);
  mkdirSync(join(fx.worktree, 'node_modules'));
  writeFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'keep\n');

  const { report, calls } = runCleanup(fx, {
    stateRoot: stateLink,
    cleanupMode: 'released-claim',
    attest: true,
    releasedRoute: releasedRouteOk(fx.worktree),
  });

  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(
    readFileSync(join(fx.worktree, 'node_modules', 'keep.txt'), 'utf8'),
    'keep\n',
  );
  assert.equal(existsSync(join(stateTarget, 'idd-skill')), false);
  assert.equal(calls.some(isWorktreeRemove), false);
  assert.equal(calls.some(isBranchDelete), false);
});

test('released cleanup with no marker or an active claim leaves the worktree and branch untouched', () => {
  const noMarker = JSON.stringify({
    state: 'unclaimed',
    action: 're_claim',
    reason: 'unclaimed',
    active_claim: null,
    evidence: {},
  });
  const active = JSON.stringify({
    state: 'non_inheritable',
    action: 'stop',
    reason: 'active-claim-non-stale',
    active_claim: { agent_id: AGENT, claim_id: CLAIM, branch: BRANCH },
    evidence: {},
  });
  for (const stdout of [noMarker, active]) {
    const fx = makeFixture();
    const { report, calls } = runCleanup(fx, {
      cleanupMode: 'released-claim',
      attest: true,
      releasedRoute: { exitCode: 0, stdout },
    });

    assert.equal(report.reason, 'released-lineage-unverified');
    assert.equal(existsSync(fx.worktree), true);
    assert.equal(
      existsSync(join(fx.primary, '.git', 'refs', 'heads', BRANCH)),
      true,
    );
    assert.equal(calls.some(isWorktreeRemove), false);
    assert.equal(calls.some(isBranchDelete), false);
  }
});

test('released cleanup dry run reports the planned removal and changes nothing', () => {
  const fx = makeFixture();
  const { report, calls } = runCleanup(fx, {
    apply: false,
    cleanupMode: 'released-claim',
    releasedRoute: releasedRouteOk(fx.worktree),
  });

  assert.equal(report.status, 'dry-run');
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(
    existsSync(join(fx.primary, '.git', 'refs', 'heads', BRANCH)),
    true,
  );
  assert.equal(calls.some(isWorktreeRemove), false);
  assert.equal(calls.some(isBranchDelete), false);
});

/**
 * A populated submodule as the linked-worktree flow leaves it (#5434): added
 * and committed in the primary checkout, so the common `.git/modules` directory
 * exists; fast-forwarded into the worktree; initialized there; then deinitialized
 * with the worktree still registered. Only the worktree-private `modules`
 * directory is left for the helper to move.
 */
function deinitializedSubmoduleInWorktree(fx: Fixture): {
  readonly worktreeModules: string;
  readonly commonModules: string;
} {
  const sub = join(fx.root, 'lib-source');
  mkdirSync(sub);
  git(sub, ['init', '-q', '-b', 'main']);
  writeAndCommit(sub, 'lib.txt', 'lib\n');
  git(fx.primary, [
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'add',
    '-q',
    sub,
    'vendor/lib',
  ]);
  git(fx.primary, ['commit', '-q', '-m', 'add submodule']);
  git(fx.worktree, ['merge', '-q', '--ff-only', 'main']);
  git(fx.worktree, [
    '-c',
    'protocol.file.allow=always',
    'submodule',
    'update',
    '--init',
    '-q',
  ]);
  git(fx.worktree, ['submodule', 'deinit', '--all']);
  // The state root exists on a real machine before any preservation move. The
  // destination check refuses without it, so the fixture creates it, as the
  // node_modules/ tests in this file do (#5434).
  mkdirSync(join(fx.root, 'state'), { mode: 0o777 });
  return {
    worktreeModules: join(
      git(fx.worktree, ['rev-parse', '--absolute-git-dir']),
      'modules',
    ),
    commonModules: join(
      git(fx.primary, ['rev-parse', '--absolute-git-dir']),
      'modules',
    ),
  };
}

/** The destination of the modules/ move for issue 4370 at the fixed test clock. */
function modulesPreservedPath(fx: Fixture): string {
  return join(
    fx.root,
    'state',
    'idd-skill',
    'f4-preserved',
    '4370-20261021T103000Z-git-modules',
  );
}

test('a deinitialized submodule modules directory moves to the preserved root, and the worktree is removed without --force (#5434)', () => {
  const fx = makeFixture();
  const { worktreeModules, commonModules } =
    deinitializedSubmoduleInWorktree(fx);
  assert.equal(
    existsSync(join(worktreeModules, 'vendor', 'lib', 'HEAD')),
    true,
  );
  // The destination leaf must be absent when the rename runs: a rename onto an
  // existing directory fails on Windows (#5434).
  const leafPresentAtRename: boolean[] = [];
  const { report, calls } = runCleanup(fx, {
    apply: true,
    branchTip: tipOf(fx.worktree, BRANCH),
    beforeRename: (_source, destination) => {
      if (destination.endsWith('-git-modules')) {
        leafPresentAtRename.push(existsSync(destination));
      }
    },
  });
  assert.equal(report.status, 'complete', JSON.stringify(report.steps));
  assert.deepEqual(leafPresentAtRename, [false]);
  const leaf = modulesPreservedPath(fx);
  assert.equal(
    existsSync(join(leaf, 'vendor', 'lib', 'HEAD')),
    true,
    'the moved directory keeps the submodule git data',
  );
  assert.equal(existsSync(worktreeModules), false);
  assert.equal(existsSync(fx.worktree), false);
  assert.equal(
    existsSync(join(commonModules, 'vendor', 'lib', 'HEAD')),
    true,
    'the common modules directory is never moved',
  );
  assert.equal(
    calls.some((args) => args.includes('--force')),
    false,
  );
  const detail = report.steps.map((step) => step.detail ?? '').join('\n');
  assert.ok(
    detail.includes(`the worktree modules/ directory was preserved at ${leaf}`),
    detail,
  );
});

test('a failed rename of the modules directory holds with the path, and nothing is removed (#5434)', () => {
  const fx = makeFixture();
  const { worktreeModules } = deinitializedSubmoduleInWorktree(fx);
  const { report, calls } = runCleanup(fx, {
    apply: true,
    branchTip: tipOf(fx.worktree, BRANCH),
    modulesRenameError: 'EXDEV',
  });
  assert.equal(
    report.reason,
    'modules-move-held',
    JSON.stringify(report.steps),
  );
  const detail =
    report.steps.find((step) => step.reason === 'modules-move-held')?.detail ??
    '';
  assert.ok(detail.includes(worktreeModules), detail);
  assert.ok(detail.includes('f4-preserved'), detail);
  assert.equal(
    existsSync(join(worktreeModules, 'vendor', 'lib', 'HEAD')),
    true,
    'the source stays where it was',
  );
  assert.equal(existsSync(modulesPreservedPath(fx)), false);
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(
    calls.some((args) => args.includes('--force')),
    false,
  );
});

test('a dry run reports an unsafe modules path as held, since apply would refuse the removal (#5434)', {
  skip: process.platform === 'win32',
}, () => {
  const fx = makeFixture();
  const { worktreeModules } = deinitializedSubmoduleInWorktree(fx);
  const elsewhere = join(fx.root, 'elsewhere');
  mkdirSync(elsewhere);
  rmSync(worktreeModules, { recursive: true, force: true });
  symlinkSync(elsewhere, worktreeModules);
  const { report, calls } = runCleanup(fx, {
    apply: false,
    branchTip: tipOf(fx.worktree, BRANCH),
  });
  assert.equal(
    report.reason,
    'worktree-remove-refused',
    JSON.stringify(report.steps),
  );
  const detail =
    report.steps.find((step) => step.step === 'step-5')?.detail ?? '';
  assert.ok(detail.includes('is not a real directory'), detail);
  assert.ok(detail.includes('would refuse the removal'), detail);
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(
    calls.some((args) => args.includes('--force')),
    false,
  );
});

test('a dry run names the modules move and writes nothing (#5434)', () => {
  const fx = makeFixture();
  const { worktreeModules } = deinitializedSubmoduleInWorktree(fx);
  const { report } = runCleanup(fx, {
    apply: false,
    branchTip: tipOf(fx.worktree, BRANCH),
  });
  const planned =
    report.steps.find((step) => step.step === 'step-5')?.detail ?? '';
  assert.ok(
    planned.includes(
      `the worktree modules/ directory would move to ${modulesPreservedPath(fx)}`,
    ),
    planned,
  );
  assert.equal(
    existsSync(join(worktreeModules, 'vendor', 'lib', 'HEAD')),
    true,
  );
  assert.equal(existsSync(modulesPreservedPath(fx)), false);
  assert.equal(existsSync(fx.worktree), true);
});

test('a modules path that is a symbolic link is held with the reason, and nothing is moved or removed (#5434)', {
  skip: process.platform === 'win32',
}, () => {
  const fx = makeFixture();
  const { worktreeModules } = deinitializedSubmoduleInWorktree(fx);
  const elsewhere = join(fx.root, 'elsewhere');
  mkdirSync(elsewhere);
  rmSync(worktreeModules, { recursive: true, force: true });
  symlinkSync(elsewhere, worktreeModules);
  const { report, calls } = runCleanup(fx, {
    apply: true,
    branchTip: tipOf(fx.worktree, BRANCH),
  });
  assert.equal(report.reason, 'worktree-remove-refused');
  const detail =
    report.steps.find((step) => step.reason === 'worktree-remove-refused')
      ?.detail ?? '';
  assert.ok(detail.includes('is not a real directory'), detail);
  assert.ok(detail.includes('f4-preserved'), detail);
  assert.equal(existsSync(modulesPreservedPath(fx)), false);
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(
    calls.some((args) => args.includes('--force')),
    false,
  );
});

test('a failed second removal restores the moved modules directory and keeps the worktree (#5434)', () => {
  const fx = makeFixture();
  const { worktreeModules } = deinitializedSubmoduleInWorktree(fx);
  const { report, calls } = runCleanup(fx, {
    apply: true,
    branchTip: tipOf(fx.worktree, BRANCH),
    secondRemoveError: true,
  });
  assert.equal(report.reason, 'worktree-remove-refused');
  const detail =
    report.steps.find((step) => step.reason === 'worktree-remove-refused')
      ?.detail ?? '';
  assert.ok(
    detail.includes(
      `the modules/ directory was restored to ${worktreeModules}`,
    ),
    detail,
  );
  assert.ok(detail.includes('f4-preserved'), detail);
  assert.equal(
    existsSync(join(worktreeModules, 'vendor', 'lib', 'HEAD')),
    true,
  );
  assert.equal(existsSync(modulesPreservedPath(fx)), false);
  assert.equal(existsSync(fx.worktree), true);
  assert.equal(
    calls.some((args) => args.includes('--force')),
    false,
  );
});
