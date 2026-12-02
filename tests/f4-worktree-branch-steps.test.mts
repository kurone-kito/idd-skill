import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { RemoteBranchDeleteVerdict } from '../src/scripts/delete-remote-branch.mts';
import {
  ancestorChain,
  classifyClaimAssert,
  classifyPostRemovalClaimAssert,
  classifyPrimaryRefusal,
  classifyProofEnvelope,
  classifyReleasedClaimLock,
  classifyReleasedClaimRoute,
  type DirectoryPrivacy,
  type F4WorktreeBranchDeps,
  type F4WorktreeBranchInput,
  type F4WorktreeBranchReport,
  type GitResult,
  isWithinRoot,
  type LstatKind,
  NEXT_ACTIONS,
  parseNulList,
  parseOverwrittenPaths,
  runF4WorktreeBranchSteps,
  type SpawnedResult,
} from '../src/scripts/f4-worktree-branch-steps.mts';
import type {
  WindowsProcessRecord,
  WindowsProcessRecords,
} from '../src/scripts/windows-process-cwd.mts';

// Fake-dependency coverage of the F4 steps 4 to 6 flow (#4370). Every git
// call, lstat, spawned helper, gh read, lock, and remote deletion is a fake
// here, so no test touches a real repository or GitHub.

const PRIMARY = '/work/primary';
const WORKTREE = '/work/issue-4370';
const BRANCH = 'issue/4370-feat-merge-gate-f4-worktree-branch';
const CLAIM = '696739a9-a2be-4b53-9f7f-6fde6c11452e';
const AGENT = 'claude-23c12b20';
const TIP = 'a'.repeat(40);
const HEAD = 'b'.repeat(40);
const MERGE = 'c'.repeat(40);
const F2 = 'd'.repeat(40);
const OTHER = 'e'.repeat(40);
const STATE_ROOT = '/state';
const COMMON_DIR = '/git-common';
const NODE_MODULES_IDENTITY = 'device-1:inode-1';
const PRESERVE_STAGING = `${WORKTREE}/.idd-f4-node_modules-test-id`;
const PRESERVE_DESTINATION =
  '/state/idd-skill/f4-preserved/4370-20261021T103000Z';

type Args = readonly string[];

interface Route {
  readonly match: (args: Args) => boolean;
  readonly result: GitResult;
}

const ok = (stdout = ''): GitResult => ({ status: 0, stdout, stderr: '' });
const fail = (stderr: string, stdout = ''): GitResult => ({
  status: 1,
  stdout,
  stderr,
});

const input = (
  overrides: Partial<F4WorktreeBranchInput> = {},
): F4WorktreeBranchInput => ({
  issueNumber: 4370,
  claimId: CLAIM,
  agentId: AGENT,
  worktree: WORKTREE,
  primaryRoot: PRIMARY,
  apply: true,
  ...overrides,
});

function postRemovalAssert(
  overrides: Record<string, unknown> = {},
): SpawnedResult {
  return {
    exitCode: 1,
    stdout: JSON.stringify({
      state: 'owner_evidence_required',
      action: 'stop',
      reason: 'claim-id-match-without-independent-owner-evidence',
      claim_id_checked: CLAIM,
      active_claim: { agent_id: AGENT, claim_id: CLAIM, branch: BRANCH },
      evidence: {
        owner_evidence: {
          worktree_identity: false,
          claim_lock_matches: null,
          generated_tokens_match: null,
          agent_and_branch_match: null,
          occupancy_probe: 'unreadable',
          occupancy_paths_match: null,
        },
        local_worktree: {
          status: 'unreadable',
          paths: [WORKTREE],
          reason: null,
        },
      },
      ...overrides,
    }),
  };
}

function claimOk(): SpawnedResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      state: 'already_owned',
      action: 'keep',
      reason: 'claim-id-match',
      claim_id_checked: CLAIM,
      active_claim: { agent_id: AGENT, claim_id: CLAIM, branch: BRANCH },
    }),
  };
}

function releasedRoute(overrides: Record<string, unknown> = {}): SpawnedResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      state: 'local_worktree_occupied',
      action: 'stop',
      reason: 'released-claim-local-worktree-occupied',
      active_claim: null,
      evidence: {
        released_claim: { agent_id: AGENT, claim_id: CLAIM, branch: BRANCH },
        local_worktree: { status: 'occupied', paths: [WORKTREE], reason: null },
        same_second_contenders: [],
        later_competing_claim: null,
      },
      ...overrides,
    }),
  };
}

const RELEASED_LOCK_OK: SpawnedResult = {
  exitCode: 0,
  stdout: JSON.stringify({
    present: true,
    holder: { claimId: CLAIM, agentId: AGENT },
  }),
};

function proofProceed(overrides: Record<string, unknown> = {}): SpawnedResult {
  return {
    exitCode: 0,
    stdout: JSON.stringify({
      verdict: 'proceed',
      reason: 'reusable',
      proof: {
        pr: 12,
        claim: CLAIM,
        branch: BRANCH,
        f2: F2,
        branchTip: TIP,
        merge: MERGE,
        head: HEAD,
        ...overrides,
      },
    }),
  };
}

function worktreeListing(
  additionalPaths: readonly string[] = [],
  lockedWorktree = false,
): string {
  const record = (path: string, branch: string): string =>
    `worktree ${path}\0HEAD ${OTHER}\0branch refs/heads/${branch}\0${path === WORKTREE && lockedWorktree ? 'locked F4 node_modules recovery required\0' : ''}\0`;
  return (
    record(PRIMARY, 'main') +
    record(WORKTREE, BRANCH) +
    additionalPaths
      .map((path, index) => record(path, `issue/other-${index}`))
      .join('')
  );
}

/** The healthy path: every check passes, and the branch is merged. */
function healthyRoutes(): Route[] {
  return [
    { match: (a) => a[0] === 'check-ref-format', result: ok() },
    { match: (a) => a[0] === 'fetch', result: ok() },
    {
      match: (a) => a[0] === 'worktree' && a[1] === 'list',
      result: ok(worktreeListing()),
    },
    { match: (a) => a[0] === 'show-ref', result: ok() },
    {
      match: (a) => a[0] === 'rev-parse' && a.includes('--git-common-dir'),
      result: ok(`${COMMON_DIR}\n`),
    },
    { match: (a) => a[0] === 'switch', result: ok() },
    { match: (a) => a[0] === '-c' && a.includes('merge'), result: ok() },
    {
      match: (a) => a[0] === 'rev-parse' && a.includes(`refs/heads/${BRANCH}`),
      result: ok(`${TIP}\n`),
    },
    {
      match: (a) => a[0] === '-C' && a[2] === 'status',
      result: ok(''),
    },
    {
      match: (a) => a[0] === '-C' && a[2] === 'submodule',
      result: ok(''),
    },
    {
      match: (a) => a[0] === '-C' && a[2] === 'ls-files' && a.includes('-z'),
      result: ok('README.md\0'),
    },
    { match: (a) => a[0] === 'worktree' && a[1] === 'remove', result: ok() },
    { match: (a) => a[0] === 'branch' && a[1] === '-d', result: ok() },
  ];
}

interface Harness {
  readonly deps: F4WorktreeBranchDeps;
  readonly events: string[];
  readonly gitCalls: { args: Args; cwd: string }[];
  readonly remoteCalls: string[];
  readonly claimCalls: string[];
  readonly releasedRouteCalls: number[];
  readonly lockCheckCalls: string[];
  readonly proofCalls: number[];
  readonly lockCalls: number[];
  readonly mkdirCalls: string[];
  readonly mkdirModes: number[];
  readonly renameCalls: string[][];
}

function remoteVerdict(
  action: RemoteBranchDeleteVerdict['action'],
  mode: 'dry-run' | 'apply',
  detail = `${action} detail`,
): RemoteBranchDeleteVerdict {
  return {
    protocolVersion: '1',
    decisionAuthority: 'instructions',
    mode,
    status:
      action === 'deleted' ||
      action === 'would-delete' ||
      action === 'already-absent'
        ? 'complete'
        : 'hold',
    action,
    branch: BRANCH,
    expectedSha: HEAD,
    observedSha: HEAD,
    detail,
  };
}

interface HarnessOptions {
  readonly routes?: Route[];
  readonly lstat?: (path: string) => LstatKind;
  readonly realpath?: (path: string) => string | null;
  readonly claims?: SpawnedResult[];
  readonly releasedRoutes?: readonly SpawnedResult[];
  readonly lockChecks?: readonly SpawnedResult[];
  readonly proof?: SpawnedResult;
  readonly base?: string | null;
  readonly autoDelete?: boolean | null;
  readonly remote?: (
    mode: 'dry-run' | 'apply',
    branch: string,
    sha: string,
  ) => RemoteBranchDeleteVerdict | null;
  readonly lockBusy?: boolean;
  readonly statusResults?: readonly GitResult[];
  readonly nestedWorktrees?: readonly string[];
  readonly lockedWorktree?: boolean;
  readonly stateRoot?: string;
  readonly now?: () => Date;
  readonly temporaryId?: () => string;
  readonly directoryPrivacy?: (path: string) => DirectoryPrivacy;
  readonly directoryIdentity?: (path: string) => string | null | undefined;
  readonly ensurePrivateDirectory?: (path: string) => void;
  readonly mkdir?: (path: string) => void;
  readonly rename?: (source: string, destination: string) => void;
  readonly replaceIdentityAfterRename?: {
    readonly destination: string;
    readonly identity: string;
  };
  /** The host platform. Unset is non-win32, so the holder check does not run. */
  readonly platform?: NodeJS.Platform;
  /** The batch process reader. Unset, a call throws, so a stray call fails. */
  readonly processRecords?: () => WindowsProcessRecords;
}

/** Build the deps: git answers by the first matching route, else success. */
function harness(options: HarnessOptions = {}): Harness {
  const routes = [...(options.routes ?? healthyRoutes())];
  const events: string[] = [];
  const gitCalls: { args: Args; cwd: string }[] = [];
  const remoteCalls: string[] = [];
  const claimCalls: string[] = [];
  const releasedRouteCalls: number[] = [];
  const lockCheckCalls: string[] = [];
  const proofCalls: number[] = [];
  const lockCalls: number[] = [];
  const statusResults = [...(options.statusResults ?? [])];
  const mkdirCalls: string[] = [];
  const mkdirModes: number[] = [];
  const renameCalls: string[][] = [];
  const createdDirectories = new Set<string>();
  const renamedDirectories = new Set<string>();
  const absentPaths = new Set<string>();
  const directoryIdentities = new Map<string, string>([
    [`${WORKTREE}/node_modules`, NODE_MODULES_IDENTITY],
  ]);
  let statusIndex = 0;
  const claims = options.claims ?? [claimOk()];
  const lstat = (path: string): LstatKind => {
    if (absentPaths.has(path)) return 'absent';
    if (renamedDirectories.has(path) || createdDirectories.has(path)) {
      return 'directory';
    }
    if (options.lstat) return options.lstat(path);
    if (path === PRESERVE_DESTINATION || path === PRESERVE_STAGING) {
      return 'absent';
    }
    const stateRoot = options.stateRoot ?? STATE_ROOT;
    if (path === stateRoot) return 'directory';
    if (
      path === `${stateRoot}/idd-skill` ||
      path === `${stateRoot}/idd-skill/f4-preserved`
    ) {
      return 'absent';
    }
    if (path.startsWith(`${stateRoot}/idd-skill/f4-preserved/`)) {
      return 'absent';
    }
    return 'directory';
  };
  const deps: F4WorktreeBranchDeps = {
    lstat,
    directoryIdentity: (path) => {
      const override = options.directoryIdentity?.(path);
      if (override !== undefined) return override;
      return (
        directoryIdentities.get(path) ??
        (lstat(path) === 'directory' ? `directory:${path}` : null)
      );
    },
    realpath: options.realpath ?? ((path) => path),
    stateRoot: options.stateRoot ?? STATE_ROOT,
    now: options.now ?? (() => new Date('2026-10-21T10:30:00.000Z')),
    temporaryId: options.temporaryId ?? (() => 'test-id'),
    inspectDirectoryPrivacy: (path) =>
      options.directoryPrivacy?.(path) ?? 'private',
    ensurePrivateDirectory: (path) => {
      events.push(`ensure-private:${path}`);
      options.ensurePrivateDirectory?.(path);
      if ((options.directoryPrivacy?.(path) ?? 'private') === 'unsafe') {
        throw new Error('directory is not private');
      }
    },
    mkdir: (path, mode) => {
      events.push(`mkdir:${path}`);
      mkdirCalls.push(path);
      mkdirModes.push(mode);
      createdDirectories.add(path);
      options.mkdir?.(path);
    },
    rename: (source, destination) => {
      events.push(`rename:${source}->${destination}`);
      renameCalls.push([source, destination]);
      options.rename?.(source, destination);
      const identity = directoryIdentities.get(source);
      directoryIdentities.delete(source);
      if (identity !== undefined)
        directoryIdentities.set(destination, identity);
      if (options.replaceIdentityAfterRename?.destination === destination) {
        directoryIdentities.set(
          destination,
          options.replaceIdentityAfterRename.identity,
        );
      }
      absentPaths.add(source);
      absentPaths.delete(destination);
      renamedDirectories.delete(source);
      renamedDirectories.add(destination);
    },
    git: (args, cwd) => {
      events.push(`git:${args.join(' ')}`);
      gitCalls.push({ args: [...args], cwd });
      if (args[0] === '-C' && args[2] === 'status') {
        const result = statusResults[statusIndex];
        statusIndex += 1;
        if (result !== undefined) return result;
      }
      if (
        args[0] === 'worktree' &&
        args[1] === 'list' &&
        (options.nestedWorktrees !== undefined ||
          options.lockedWorktree !== undefined)
      ) {
        return ok(
          worktreeListing(
            options.nestedWorktrees,
            options.lockedWorktree ?? false,
          ),
        );
      }
      const route = routes.find((candidate) => candidate.match(args));
      return route ? route.result : ok();
    },
    assertClaim: (worktree) => {
      events.push(`assert-claim:${worktree}`);
      claimCalls.push(worktree);
      const index = Math.min(claimCalls.length - 1, claims.length - 1);
      return claims[index] as SpawnedResult;
    },
    releasedClaimCheck: () => {
      releasedRouteCalls.push(releasedRouteCalls.length + 1);
      const routes = options.releasedRoutes ?? [releasedRoute()];
      return routes[
        Math.min(releasedRouteCalls.length - 1, routes.length - 1)
      ] as SpawnedResult;
    },
    claimLockCheck: (worktree) => {
      lockCheckCalls.push(worktree);
      const locks = options.lockChecks ?? [RELEASED_LOCK_OK];
      return locks[
        Math.min(lockCheckCalls.length - 1, locks.length - 1)
      ] as SpawnedResult;
    },
    proofDryRun: () => {
      proofCalls.push(proofCalls.length + 1);
      return options.proof ?? proofProceed();
    },
    prBaseRef: () => (options.base === undefined ? 'main' : options.base),
    deleteBranchOnMerge: () =>
      options.autoDelete === undefined ? true : options.autoDelete,
    remoteDelete: (mode, branch, sha) => {
      remoteCalls.push(`${mode}:${branch}:${sha}`);
      if (options.remote) {
        return options.remote(mode, branch, sha);
      }
      return remoteVerdict(
        mode === 'dry-run' ? 'would-delete' : 'deleted',
        mode,
      );
    },
    withCloneLock: (run) => {
      lockCalls.push(1);
      if (options.lockBusy) {
        return { acquired: false };
      }
      return { acquired: true, value: run() };
    },
    platform: options.platform ?? 'linux',
    readWindowsProcesses: () => {
      events.push('process-read');
      if (options.processRecords === undefined) {
        throw new Error('the process reader is not expected in this test');
      }
      return options.processRecords();
    },
  };
  return {
    deps,
    events,
    gitCalls,
    remoteCalls,
    claimCalls,
    releasedRouteCalls,
    lockCheckCalls,
    proofCalls,
    lockCalls,
    mkdirCalls,
    mkdirModes,
    renameCalls,
  };
}

function stepsOf(report: {
  steps: readonly { step: string; status: string }[];
}): string[] {
  return report.steps.map((entry) => `${entry.step}:${entry.status}`);
}

test('the healthy apply path completes every step in order', () => {
  const h = harness();
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'complete');
  assert.equal(report.failedStep, null);
  assert.deepEqual(report.notRunSteps, []);
  assert.deepEqual(stepsOf(report), [
    'path-check:passed',
    'claim-check:passed',
    'proof-check:passed',
    'step-4:done',
    'step-5:done',
    'claim-check:passed',
    'step-6:skipped',
  ]);
  const removal = h.gitCalls.find(
    (c) => c.args[0] === 'worktree' && c.args[1] === 'remove',
  );
  assert.deepEqual(removal?.args, ['worktree', 'remove', WORKTREE]);
  assert.equal(
    h.gitCalls.some((c) => c.args.includes('--force')),
    false,
    'no git call may carry --force',
  );
});

test('a dry run mutates nothing and reports the steps it would run', () => {
  const h = harness({ autoDelete: false, routes: healthyWithGitDir() });
  const report = runF4WorktreeBranchSteps(input({ apply: false }), h.deps);
  assert.equal(report.status, 'dry-run');
  assert.equal(report.mode, 'dry-run');
  assert.deepEqual(stepsOf(report).slice(3, 4), ['step-4:would-run']);
  const mutating = h.gitCalls.filter((c) => {
    const [first, second] = c.args;
    return (
      first === 'fetch' ||
      first === 'switch' ||
      (first === '-c' && c.args.includes('merge')) ||
      (first === 'worktree' && second === 'remove') ||
      (first === 'branch' && second === '-d')
    );
  });
  assert.deepEqual(mutating, []);
  assert.deepEqual(h.remoteCalls, [`dry-run:${BRANCH}:${HEAD}`]);
  assert.equal(h.lockCalls.length, 0, 'a dry run takes no clone lock');
});

test('a dry run holds on a development branch in use, as apply does', () => {
  const listing = `worktree ${PRIMARY}\0HEAD ${OTHER}\0branch refs/heads/scratch\0\0worktree /work/other-holder\0HEAD ${OTHER}\0branch refs/heads/main\0\0`;
  const h = harness({
    autoDelete: false,
    routes: [
      {
        match: (a) => a[0] === 'worktree' && a[1] === 'list',
        result: ok(listing),
      },
    ],
  });
  const report = runF4WorktreeBranchSteps(input({ apply: false }), h.deps);
  assert.equal(report.reason, 'development-branch-in-use');
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'fetch'),
    false,
    'a dry run never fetches',
  );
});

test('a dry run reports an unreadable base ref as apply does', () => {
  const report = runF4WorktreeBranchSteps(
    input({ apply: false }),
    harness({ base: null }).deps,
  );
  assert.equal(report.reason, 'base-ref-unreadable');
});

test('the proof dry run is the only proof read, and nothing posts a proof', () => {
  const h = harness();
  runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(h.proofCalls.length, 1);
});

test('a lost claim before step 4 holds before any other read', () => {
  const claimLost = {
    exitCode: 1,
    stdout: JSON.stringify({ state: 'non_inheritable', action: 'stop' }),
  };
  const h = harness({ claims: [claimLost] });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'hold');
  assert.equal(report.reason, 'claim-lost');
  assert.equal(report.nextAction, NEXT_ACTIONS['claim-lost']);
  assert.equal(h.proofCalls.length, 0);
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'fetch'),
    false,
  );
});

test('owner evidence required holds with its own code', () => {
  const needed = {
    exitCode: 1,
    stdout: JSON.stringify({
      state: 'owner_evidence_required',
      action: 'stop',
    }),
  };
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({ claims: [needed] }).deps,
  );
  assert.equal(report.reason, 'owner-evidence-required');
});

test('a symlink on the worktree path holds before any claim or git call', () => {
  const h = harness({
    lstat: (path) => (path === WORKTREE ? 'symlink' : 'directory'),
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'symlink-path');
  assert.equal(h.claimCalls.length, 0);
  assert.equal(h.gitCalls.length, 0);
});

test('the primary worktree is never the removal target', () => {
  const report = runF4WorktreeBranchSteps(
    input({ worktree: PRIMARY }),
    harness().deps,
  );
  assert.equal(report.reason, 'inconsistent-worktree-state');
});

test('each proof hold keeps its reason code and next action', () => {
  const reasons = [
    'claim-or-lock',
    'pr-state',
    'ref-read',
    'marker-read-failed',
    'branch-absent',
    'conflicting-marker',
    'watermark-unauthenticated',
    'claim-activation-unknown',
  ] as const;
  for (const reason of reasons) {
    const proof = {
      exitCode: 1,
      stdout: JSON.stringify({
        verdict: reason === 'claim-or-lock' ? 'stop' : 'hold',
        reason,
      }),
    };
    const report = runF4WorktreeBranchSteps(input(), harness({ proof }).deps);
    assert.equal(report.status, 'hold', reason);
    assert.equal(report.reason, reason);
    assert.equal(report.nextAction, NEXT_ACTIONS[reason]);
  }
});

test('a missing proof holds with proof-missing and points at step 3', () => {
  const proof = {
    exitCode: 1,
    stdout: JSON.stringify({ verdict: 'post', reason: null }),
  };
  const report = runF4WorktreeBranchSteps(input(), harness({ proof }).deps);
  assert.equal(report.reason, 'proof-missing');
  assert.match(report.nextAction ?? '', /step 3/u);
});

test('a proceed verdict with a non-zero exit is not trusted', () => {
  const proof = { exitCode: 1, stdout: proofProceed().stdout };
  const report = runF4WorktreeBranchSteps(input(), harness({ proof }).deps);
  assert.equal(report.reason, 'proof-unreadable');
});

test('an unregistered claimed worktree holds with proof-worktree-missing and its cause', () => {
  const proof = {
    exitCode: 1,
    stdout: '',
    stderr:
      '--worktree /work/gone is not a worktree that git worktree list --porcelain registers for this repository\n',
  };
  const report = runF4WorktreeBranchSteps(input(), harness({ proof }).deps);
  assert.equal(report.reason, 'proof-worktree-missing');
  assert.equal(report.nextAction, NEXT_ACTIONS['proof-worktree-missing']);
  assert.match(report.steps[2]?.detail ?? '', /registers for this repository/u);
});

test('an unreadable proof envelope holds with proof-unreadable', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({ proof: { exitCode: 1, stdout: 'not json' } }).deps,
  );
  assert.equal(report.reason, 'proof-unreadable');
});

test('a proof for another branch conflicts with the claim', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      proof: proofProceed({ branch: 'issue/other' }),
    }).deps,
  );
  assert.equal(report.reason, 'conflicting-marker');
});

test('a lock that another session holds stops the run with lock-busy', () => {
  const h = harness({ lockBusy: true });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'lock-busy');
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'fetch'),
    false,
  );
});

test('an exception from a dependency reports a failed step, not a throw', () => {
  const h = harness();
  const deps: F4WorktreeBranchDeps = {
    ...h.deps,
    git: (args, cwd) => {
      if (args[0] === 'fetch') {
        throw new Error('network reset during fetch');
      }
      return h.deps.git(args, cwd);
    },
  };
  const report = runF4WorktreeBranchSteps(input(), deps);
  assert.equal(report.status, 'failed');
  assert.equal(report.failedStep, 'step-4');
  assert.deepEqual(report.notRunSteps, [
    'step-5',
    'claim-check (before-step-6)',
    'step-6',
  ]);
  assert.match(report.nextAction ?? '', /network reset/u);
});

test('a failed fetch holds at step 4 and changes nothing', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        {
          match: (a) => a[0] === 'fetch',
          result: fail('fatal: unable to access remote'),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'fetch-failed');
  assert.equal(report.failedStep, null);
});

test('an unreadable base ref holds at step 4', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({ base: null }).deps,
  );
  assert.equal(report.reason, 'base-ref-unreadable');
});

test('an unreadable development branch ref holds instead of reading as absent', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        {
          match: (a) => a[0] === 'show-ref' && a.includes('refs/heads/main'),
          result: { status: 128, stdout: '', stderr: 'fatal: bad object' },
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'primary-update-failed');
});

test('an unreadable worktree list fails closed as inconsistent-worktree-state', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        {
          match: (a) => a[0] === 'worktree' && a[1] === 'list',
          result: fail('fatal: not a repository'),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'inconsistent-worktree-state');
  assert.equal(report.failedStep, null);
});

test('a development branch name that starts with a dash holds base-ref-unreadable', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({ base: '-x' }).deps,
  );
  assert.equal(report.reason, 'base-ref-unreadable');
});

test('a development branch checked out elsewhere holds before the switch', () => {
  const listing = `worktree ${PRIMARY}\0HEAD ${OTHER}\0branch refs/heads/scratch\0\0worktree /work/other-holder\0HEAD ${OTHER}\0branch refs/heads/main\0\0`;
  const h = harness({
    routes: [
      {
        match: (a) => a[0] === 'worktree' && a[1] === 'list',
        result: ok(listing),
      },
    ],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'development-branch-in-use');
  assert.match(report.steps[3]?.detail ?? '', /other-holder/u);
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'switch'),
    false,
  );
});

test('the probed switch refusal for a branch used by a worktree holds in use', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        {
          match: (a) => a[0] === 'switch',
          result: fail(
            `fatal: 'main' is already used by worktree at '/work/x'`,
          ),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'development-branch-in-use');
});

test('the probed diverged refusal holds with development-branch-diverged', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        {
          match: (a) => a.includes('merge'),
          result: fail(
            "hint: Diverging branches can't be fast-forwarded\nfatal: Not possible to fast-forward, aborting.",
          ),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'development-branch-diverged');
});

test('the probed tracked-change refusal holds with primary-worktree-dirty', () => {
  const text =
    'error: Your local changes to the following files would be overwritten by merge:\n\tbase.txt\nPlease commit your changes or stash them before you merge.\nAborting';
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [{ match: (a) => a.includes('merge'), result: fail(text) }],
    }).deps,
  );
  assert.equal(report.reason, 'primary-worktree-dirty');
});

test('an untracked overwrite of an ignored file holds with primary-ignored-overwrite', () => {
  const text =
    'error: The following untracked working tree files would be overwritten by merge:\n\tign.txt\nPlease move or remove them before you merge.\nAborting';
  const h = harness({
    routes: [
      { match: (a) => a.includes('merge'), result: fail(text) },
      { match: (a) => a[0] === 'check-ignore', result: ok('ign.txt\n') },
    ],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'primary-ignored-overwrite');
});

test('an untracked overwrite of a non-ignored file stays primary-worktree-dirty', () => {
  const text =
    'error: The following untracked working tree files would be overwritten by merge:\n\tnote.txt\nAborting';
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        { match: (a) => a.includes('merge'), result: fail(text) },
        {
          match: (a) => a[0] === 'check-ignore',
          result: { status: 1, stdout: '', stderr: '' },
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'primary-worktree-dirty');
});

test('an unclassified refusal holds with primary-update-failed', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        {
          match: (a) => a.includes('merge'),
          result: fail('fatal: something new'),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'primary-update-failed');
});

test('a dirty worktree holds at step 5 and removes nothing', () => {
  const h = harness({
    routes: [
      ...healthyRoutes().slice(0, 8),
      {
        match: (a) => a[0] === '-C' && a[2] === 'status',
        result: ok('?? scratch.txt\n'),
      },
    ],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.equal(report.failedStep, null);
  assert.deepEqual(report.notRunSteps, [
    'claim-check (before-step-6)',
    'step-6',
  ]);
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove'),
    false,
  );
});

test('an ignored-only file in the worktree still holds dirty-worktree', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        ...healthyRoutes().slice(0, 8),
        {
          match: (a) => a[0] === '-C' && a[2] === 'status',
          result: ok('!! build/\n'),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'dirty-worktree');
});

test('a lone ignored node_modules directory moves after the claim check', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n'), ok('')],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'complete');
  assert.deepEqual(h.renameCalls, [
    [`${WORKTREE}/node_modules`, PRESERVE_STAGING],
    [PRESERVE_STAGING, PRESERVE_DESTINATION],
  ]);
  assert.deepEqual(h.mkdirCalls, [
    `${STATE_ROOT}/idd-skill`,
    `${STATE_ROOT}/idd-skill/f4-preserved`,
  ]);
  assert.deepEqual(h.mkdirModes, [0o700, 0o700]);
  assert.equal(h.claimCalls.length, 5);
  const finalStatus = h.events.lastIndexOf(
    `git:-C ${WORKTREE} status --porcelain --ignored --untracked-files=normal`,
  );
  const finalAssert = h.events
    .slice(0, finalStatus)
    .lastIndexOf(`assert-claim:${WORKTREE}`);
  const removal = h.events.indexOf(`git:worktree remove ${WORKTREE}`);
  assert.ok(finalAssert >= 0 && finalStatus > finalAssert);
  assert.ok(removal > finalStatus);
  assert.deepEqual(h.events.slice(finalAssert, removal + 1), [
    `assert-claim:${WORKTREE}`,
    `git:-C ${WORKTREE} status --porcelain --ignored --untracked-files=normal`,
    `git:worktree remove ${WORKTREE}`,
  ]);
  assert.ok(finalAssert < finalStatus && finalStatus < removal);
  assert.equal(
    report.steps.find((step) => step.step === 'step-5')?.detail,
    `node_modules/ was preserved at ${PRESERVE_DESTINATION}`,
  );
});

test('an unsafe node_modules directory holds before creating the destination', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    directoryPrivacy: (path) =>
      path === `${WORKTREE}/node_modules` ? 'unsafe' : 'private',
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(report.steps.at(-1)?.detail ?? '', /ownership or privacy/);
  assert.deepEqual(h.mkdirCalls, []);
  assert.deepEqual(h.renameCalls, []);
});

test('a dry run reports the node_modules destination without creating or moving it', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    routes: healthyWithGitDir(),
  });
  const report = runF4WorktreeBranchSteps(input({ apply: false }), h.deps);
  assert.equal(report.status, 'dry-run');
  assert.match(
    report.steps.find((step) => step.step === 'step-5')?.detail ?? '',
    new RegExp(PRESERVE_DESTINATION.replaceAll('/', '\\/')),
  );
  assert.deepEqual(h.mkdirCalls, []);
  assert.deepEqual(h.renameCalls, []);
});

test('a lone ignored node_modules path that is not a real directory still holds', () => {
  for (const kind of ['symlink', 'file'] as const) {
    const h = harness({
      statusResults: [ok('!! node_modules/\n')],
      lstat: (path) =>
        path === `${WORKTREE}/node_modules`
          ? kind
          : path === PRESERVE_DESTINATION
            ? 'absent'
            : 'directory',
    });
    const report = runF4WorktreeBranchSteps(input(), h.deps);
    assert.equal(report.reason, 'dirty-worktree');
    assert.match(
      report.steps.at(-1)?.detail ?? '',
      /did not move node_modules/,
    );
    assert.deepEqual(h.renameCalls, []);
  }
});

test('a registered worktree inside node_modules prevents the move', () => {
  const nested = `${WORKTREE}/node_modules/nested-checkout`;
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    nestedWorktrees: [nested],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(report.steps.at(-1)?.detail ?? '', new RegExp(nested));
  assert.match(report.steps.at(-1)?.detail ?? '', /did not move node_modules/);
  assert.deepEqual(h.renameCalls, []);
});

test('a destination inside the Git common directory holds without moving node_modules', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    stateRoot: COMMON_DIR,
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /protected Git common directory/,
  );
  assert.deepEqual(h.renameCalls, []);
});

test('a filesystem-root state root holds before privacy changes or moving node_modules', () => {
  const privacyPaths: string[] = [];
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    stateRoot: '/',
    directoryPrivacy: (path) => {
      privacyPaths.push(path);
      return 'private';
    },
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /state root resolves to a filesystem root/,
  );
  assert.equal(privacyPaths.includes('/'), false);
  assert.deepEqual(h.mkdirCalls, []);
  assert.deepEqual(h.renameCalls, []);
});

for (const parent of [
  STATE_ROOT,
  `${STATE_ROOT}/idd-skill`,
  `${STATE_ROOT}/idd-skill/f4-preserved`,
]) {
  test(`a replaced preservation parent ${parent} restores the staged tree and holds`, () => {
    let staged = false;
    const h = harness({
      statusResults: [ok('!! node_modules/\n')],
      rename: (_source, destination) => {
        if (destination === PRESERVE_STAGING) staged = true;
      },
      directoryIdentity: (path) =>
        staged && path === parent ? 'replacement-parent' : undefined,
    });
    const report = runF4WorktreeBranchSteps(input(), h.deps);
    assert.equal(report.reason, 'dirty-worktree');
    assert.match(
      report.steps.at(-1)?.detail ?? '',
      /destination parent .* changed after inspection/,
    );
    assert.deepEqual(h.renameCalls, [
      [`${WORKTREE}/node_modules`, PRESERVE_STAGING],
      [PRESERVE_STAGING, `${WORKTREE}/node_modules`],
    ]);
    assert.equal(
      h.gitCalls.some(
        (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
      ),
      false,
    );
  });
}

test('a parent replacement during directory creation holds before staging', () => {
  let replaced = false;
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    mkdir: () => {
      replaced = true;
    },
    directoryIdentity: (path) =>
      replaced && path === STATE_ROOT ? 'replacement-parent' : undefined,
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /destination parent .* changed after inspection/,
  );
  assert.deepEqual(h.renameCalls, []);
});

test('an unreadable preservation parent identity holds in dry-run without mutation', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    directoryIdentity: (path) => (path === STATE_ROOT ? null : undefined),
  });
  const report = runF4WorktreeBranchSteps(input({ apply: false }), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /no verified directory identity/,
  );
  assert.deepEqual(h.mkdirCalls, []);
  assert.deepEqual(h.renameCalls, []);
});

test('a staged replacement object is retained when its identity changed', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    replaceIdentityAfterRename: {
      destination: PRESERVE_STAGING,
      identity: 'device-2:inode-2',
    },
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /retained because its directory identity/,
  );
  assert.deepEqual(h.renameCalls, [
    [`${WORKTREE}/node_modules`, PRESERVE_STAGING],
  ]);
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
});

test('a destination identity replacement retains the object and locks cleanup', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    replaceIdentityAfterRename: {
      destination: PRESERVE_DESTINATION,
      identity: 'device-2:inode-2',
    },
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /retained because its directory identity/,
  );
  assert.deepEqual(h.renameCalls, [
    [`${WORKTREE}/node_modules`, PRESERVE_STAGING],
    [PRESERVE_STAGING, PRESERVE_DESTINATION],
  ]);
  assert.match(report.steps.at(-1)?.detail ?? '', /worktree was locked/);
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'lock',
    ),
    true,
  );
  const rerun = harness({ lockedWorktree: true });
  const rerunReport = runF4WorktreeBranchSteps(input(), rerun.deps);
  assert.equal(rerunReport.reason, 'inconsistent-worktree-state');
  assert.match(rerunReport.steps.at(-1)?.detail ?? '', /worktree is locked/);
  assert.equal(
    rerun.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
});

test('a final preservation privacy failure restores node_modules to the worktree', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n')],
    ensurePrivateDirectory: (path) => {
      if (path === PRESERVE_DESTINATION) {
        throw new Error('simulated final privacy failure');
      }
    },
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    new RegExp(`restored to ${WORKTREE}/node_modules`),
  );
  assert.deepEqual(h.renameCalls, [
    [`${WORKTREE}/node_modules`, PRESERVE_STAGING],
    [PRESERVE_STAGING, PRESERVE_DESTINATION],
    [PRESERVE_DESTINATION, `${WORKTREE}/node_modules`],
  ]);
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
});

test('an unverified final privacy recovery locks the worktree against cleanup', () => {
  const first = harness({
    statusResults: [ok('!! node_modules/\n')],
    ensurePrivateDirectory: (path) => {
      if (path === PRESERVE_DESTINATION) {
        throw new Error('simulated final privacy failure');
      }
    },
    rename: (source, destination) => {
      if (
        source === PRESERVE_DESTINATION &&
        destination === `${WORKTREE}/node_modules`
      ) {
        throw new Error('simulated restoration failure');
      }
    },
  });
  const report = runF4WorktreeBranchSteps(input(), first.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /automatic restoration failed/,
  );
  assert.match(report.steps.at(-1)?.detail ?? '', /worktree was locked/);
  assert.equal(
    first.gitCalls.some(
      (call) =>
        call.args[0] === 'worktree' &&
        call.args[1] === 'lock' &&
        call.args.at(-1) === WORKTREE,
    ),
    true,
  );

  const rerun = harness({
    lockedWorktree: true,
    statusResults: [ok('!! node_modules/\n')],
  });
  const rerunReport = runF4WorktreeBranchSteps(input(), rerun.deps);
  assert.equal(rerunReport.reason, 'inconsistent-worktree-state');
  assert.match(rerunReport.steps.at(-1)?.detail ?? '', /worktree is locked/);
  assert.equal(
    rerun.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
});

test('a claim lost after the move keeps the preserved tree and worktree', () => {
  const lost = {
    exitCode: 0,
    stdout: JSON.stringify({ state: 'disputed', action: 'stop' }),
  };
  const h = harness({
    statusResults: [ok('!! node_modules/\n'), ok('')],
    claims: [claimOk(), claimOk(), claimOk(), lost],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'claim-lost');
  assert.match(report.steps.at(-1)?.detail ?? '', /preserving node_modules/);
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
  assert.deepEqual(h.renameCalls, [
    [`${WORKTREE}/node_modules`, PRESERVE_STAGING],
    [PRESERVE_STAGING, PRESERVE_DESTINATION],
  ]);
});

test('a new ignored entry after the final claim assertion prevents removal', () => {
  const h = harness({
    statusResults: [ok('!! node_modules/\n'), ok(''), ok('!! node_modules/\n')],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'dirty-worktree');
  assert.match(
    report.steps.at(-1)?.detail ?? '',
    /status output after the final claim assertion/,
  );
  assert.deepEqual(h.renameCalls, [
    [`${WORKTREE}/node_modules`, PRESERVE_STAGING],
    [PRESERVE_STAGING, PRESERVE_DESTINATION],
  ]);
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
});

test('a skip-worktree entry holds dirty-worktree, since git status cannot vouch for it', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        ...healthyRoutes().slice(0, 9),
        {
          match: (a) =>
            a[0] === '-C' && a[2] === 'ls-files' && a.includes('-v'),
          result: ok('S README.md\n'),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'dirty-worktree');
});

test('a populated submodule holds with submodule-worktree and an uninitialized one does not', () => {
  const populated = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        ...healthyRoutes().slice(0, 8),
        {
          match: (a) => a[0] === '-C' && a[2] === 'submodule',
          result: ok(` ${OTHER} vendor/lib (heads/main)\n`),
        },
      ],
    }).deps,
  );
  assert.equal(populated.reason, 'submodule-worktree');
  const uninitialized = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        ...healthyRoutes().slice(0, 8),
        {
          match: (a) => a[0] === '-C' && a[2] === 'submodule',
          result: ok(`-${OTHER} vendor/lib\n`),
        },
      ],
    }).deps,
  );
  assert.equal(uninitialized.status, 'complete');
});

test('a tracked symlink whose target leaves the worktree holds symlink-path', () => {
  const h = harness({
    routes: [
      ...healthyRoutes().slice(0, 9),
      {
        match: (a) => a[0] === '-C' && a[2] === 'ls-files' && a.includes('-z'),
        result: ok('link\0'),
      },
    ],
    lstat: (path) => (path === `${WORKTREE}/link` ? 'symlink' : 'directory'),
  });
  // The fake realpath resolves the link outside the worktree.
  const withTarget: F4WorktreeBranchDeps = {
    ...h.deps,
    realpath: (p) => (p === `${WORKTREE}/link` ? '/outside/dir' : p),
  };
  const report = runF4WorktreeBranchSteps(input(), withTarget);
  assert.equal(report.reason, 'symlink-path');
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove'),
    false,
  );
});

test('a tracked symlink that stays inside the worktree is allowed', () => {
  const h = harness({
    routes: [
      ...healthyRoutes().slice(0, 9),
      {
        match: (a) => a[0] === '-C' && a[2] === 'ls-files' && a.includes('-z'),
        result: ok('alias\0'),
      },
    ],
    lstat: (path) => (path === `${WORKTREE}/alias` ? 'symlink' : 'directory'),
  });
  const withTarget: F4WorktreeBranchDeps = {
    ...h.deps,
    realpath: (p) => (p === `${WORKTREE}/alias` ? `${WORKTREE}/README.md` : p),
  };
  assert.equal(
    runF4WorktreeBranchSteps(input(), withTarget).status,
    'complete',
  );
});

test('both absent with a branch tip that differs from the proof holds branch-tip-mismatch', () => {
  const listing = `worktree ${PRIMARY}\0HEAD ${OTHER}\0branch refs/heads/main\0\0`;
  const h = harness({
    lstat: (path) => (path === WORKTREE ? 'absent' : 'directory'),
    routes: [
      {
        match: (a) => a[0] === 'worktree' && a[1] === 'list',
        result: ok(listing),
      },
      {
        match: (a) => a[0] === 'show-ref' && a.includes(`refs/heads/${BRANCH}`),
        result: ok(),
      },
      { match: (a) => a[0] === 'rev-parse', result: ok(`${OTHER}\n`) },
    ],
  });
  assert.equal(
    runF4WorktreeBranchSteps(input(), h.deps).reason,
    'branch-tip-mismatch',
  );
});

test('a worktree whose branch ref is missing holds branch-tip-mismatch', () => {
  const h = harness({
    routes: [
      {
        match: (a) => a[0] === 'worktree' && a[1] === 'list',
        result: ok(worktreeListing()),
      },
      { match: (a) => a[0] === 'rev-parse', result: fail('') },
    ],
  });
  assert.equal(
    runF4WorktreeBranchSteps(input(), h.deps).reason,
    'branch-tip-mismatch',
  );
});

test('a worktree registered on another branch holds inconsistent-worktree-state', () => {
  const listing = `worktree ${PRIMARY}\0HEAD ${OTHER}\0branch refs/heads/main\0\0worktree ${WORKTREE}\0HEAD ${OTHER}\0branch refs/heads/issue/other\0\0`;
  const h = harness({
    routes: [
      {
        match: (a) => a[0] === 'worktree' && a[1] === 'list',
        result: ok(listing),
      },
    ],
  });
  assert.equal(
    runF4WorktreeBranchSteps(input(), h.deps).reason,
    'inconsistent-worktree-state',
  );
});

test('a registration marked prunable while its path is missing holds inconsistent-worktree-state', () => {
  const listing = `worktree ${PRIMARY}\0HEAD ${OTHER}\0branch refs/heads/main\0\0worktree ${WORKTREE}\0HEAD ${OTHER}\0branch refs/heads/${BRANCH}\0prunable gitdir file points to non-existent location\0\0`;
  const h = harness({
    lstat: (path) => (path === WORKTREE ? 'absent' : 'directory'),
    routes: [
      {
        match: (a) => a[0] === 'worktree' && a[1] === 'list',
        result: ok(listing),
      },
    ],
  });
  assert.equal(
    runF4WorktreeBranchSteps(input(), h.deps).reason,
    'inconsistent-worktree-state',
  );
});

test('a branch tip that differs from the proof holds with branch-tip-mismatch', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        ...healthyRoutes().slice(0, 6),
        { match: (a) => a[0] === 'rev-parse', result: ok(`${OTHER}\n`) },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'branch-tip-mismatch');
});

test('a path that exists but is not registered holds with inconsistent-worktree-state', () => {
  const listing = `worktree ${PRIMARY}\0HEAD ${OTHER}\0branch refs/heads/main\0\0`;
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        {
          match: (a) => a[0] === 'worktree' && a[1] === 'list',
          result: ok(listing),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'inconsistent-worktree-state');
});

test('both absent skips the removal and completes when the branch is absent', () => {
  const listing = `worktree ${PRIMARY}\0HEAD ${OTHER}\0branch refs/heads/main\0\0`;
  const h = harness({
    lstat: (path) => (path === WORKTREE ? 'absent' : 'directory'),
    routes: [
      { match: (a) => a[0] === 'check-ref-format', result: ok() },
      { match: (a) => a[0] === 'fetch', result: ok() },
      {
        match: (a) => a[0] === 'worktree' && a[1] === 'list',
        result: ok(listing),
      },
      {
        match: (a) => a[0] === 'show-ref' && a.includes(`refs/heads/${BRANCH}`),
        result: fail(''),
      },
      { match: (a) => a[0] === 'rev-parse', result: fail('') },
      { match: (a) => a[0] === 'switch', result: ok() },
      { match: (a) => a[0] === '-c' && a.includes('merge'), result: ok() },
    ],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'complete');
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove'),
    false,
  );
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'branch' && c.args[1] === '-d'),
    false,
  );
});

test('a refused branch delete keeps the branch when its tip equals the proof head', () => {
  // The tip is HEAD everywhere, so the proof names HEAD as both tip and head.
  const h = harness({
    proof: proofProceed({ branchTip: HEAD }),
    routes: [
      ...healthyRoutes().slice(0, 6),
      { match: (a) => a[0] === 'rev-parse', result: ok(`${HEAD}\n`) },
      {
        match: (a) => a[0] === 'branch' && a[1] === '-d',
        result: fail('error: not fully merged'),
      },
    ],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'complete');
  assert.equal(
    report.steps.find((entry) => entry.step === 'step-5')?.status,
    'done',
  );
});

test('a refused branch delete with a different tip holds with local-branch-unmerged-commits', () => {
  const h = harness({
    routes: [
      ...healthyRoutes().slice(0, 6),
      { match: (a) => a[0] === 'rev-parse', result: ok(`${TIP}\n`) },
      {
        match: (a) => a[0] === 'branch' && a[1] === '-d',
        result: fail('error: not fully merged'),
      },
    ],
  });
  // The proof names HEAD as the head, while the local tip is TIP: refusal holds.
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'local-branch-unmerged-commits');
});

test('a refused worktree removal fails at step 5 and names the steps not yet run', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        ...healthyRoutes().slice(0, 10),
        {
          match: (a) => a[0] === 'worktree' && a[1] === 'remove',
          result: fail('fatal: contains modified files'),
        },
      ],
    }).deps,
  );
  assert.equal(report.status, 'failed');
  assert.equal(report.failedStep, 'step-5');
  assert.equal(report.reason, 'worktree-remove-refused');
  assert.deepEqual(report.notRunSteps, [
    'claim-check (before-step-6)',
    'step-6',
  ]);
});

test('a claim lost while waiting for the clone lock holds before the fetch', () => {
  const lost = {
    exitCode: 1,
    stdout: JSON.stringify({ state: 'non_inheritable', action: 'stop' }),
  };
  const h = harness({ claims: [claimOk(), lost] });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'claim-lost');
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'fetch'),
    false,
  );
});

test('a lost claim before removal stops before the worktree is removed', () => {
  const h = harness({
    claims: [
      claimOk(),
      {
        exitCode: 1,
        stdout: JSON.stringify({ state: 'non_inheritable', action: 'stop' }),
      },
    ],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'claim-lost');
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove'),
    false,
  );
});

test('a claim lost before step 6 holds and makes no remote call', () => {
  const h = harness({
    claims: [
      claimOk(),
      claimOk(),
      claimOk(),
      {
        exitCode: 1,
        stdout: JSON.stringify({ state: 'non_inheritable', action: 'stop' }),
      },
    ],
    autoDelete: false,
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'claim-lost');
  assert.deepEqual(h.remoteCalls, []);
});

test('an unreadable delete_branch_on_merge setting holds', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({ autoDelete: null }).deps,
  );
  assert.equal(report.reason, 'delete-setting-unreadable');
});

test('a false setting runs the remote dry run, then the apply with the proof head', () => {
  const h = harness({ autoDelete: false });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'complete');
  assert.deepEqual(h.remoteCalls, [
    `dry-run:${BRANCH}:${HEAD}`,
    `apply:${BRANCH}:${HEAD}`,
  ]);
});

test('an already absent remote branch completes without an apply', () => {
  const h = harness({
    autoDelete: false,
    remote: () => remoteVerdict('already-absent', 'dry-run'),
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'complete');
  assert.deepEqual(h.remoteCalls, [`dry-run:${BRANCH}:${HEAD}`]);
});

test('a remote helper hold reports its own action code and detail', () => {
  const h = harness({
    autoDelete: false,
    remote: (mode) =>
      mode === 'dry-run'
        ? remoteVerdict(
            'remote-sha-mismatch',
            'dry-run',
            'the remote moved past the proof head',
          )
        : null,
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'remote-sha-mismatch');
  assert.equal(report.nextAction, 'the remote moved past the proof head');
});

test('a failure at step 6 after step 5 succeeded names the failed step', () => {
  const h = harness({
    autoDelete: false,
    remote: (mode) => {
      if (mode === 'apply') {
        throw new Error('network reset during the delete');
      }
      return remoteVerdict('would-delete', 'dry-run');
    },
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'failed');
  assert.equal(report.failedStep, 'step-6');
  assert.deepEqual(report.notRunSteps, []);
  assert.equal(
    h.gitCalls.some((c) => c.args[0] === 'worktree' && c.args[1] === 'remove'),
    true,
    'step 5 completed before the failure',
  );
});

test('the removal is always the claimed path, so an unrelated worktree is untouched', () => {
  const h = harness();
  runF4WorktreeBranchSteps(input(), h.deps);
  const removals = h.gitCalls.filter(
    (c) => c.args[0] === 'worktree' && c.args[1] === 'remove',
  );
  assert.equal(removals.length, 1);
  assert.equal(removals[0]?.args[2], WORKTREE);
});

test('released lineage classifier accepts only an exact sole worktree occupant', () => {
  assert.deepEqual(
    classifyReleasedClaimRoute(
      releasedRoute(),
      CLAIM,
      AGENT,
      WORKTREE,
      (path) => path,
    ),
    { ok: true, lineage: { kind: 'released', branch: BRANCH } },
  );
  const stale = JSON.parse(releasedRoute().stdout) as Record<string, unknown>;
  stale.reason = 'stale-claim-local-worktree-occupied';
  stale.active_claim = { agent_id: AGENT, claim_id: CLAIM, branch: BRANCH };
  (stale.evidence as Record<string, unknown>).released_claim = undefined;
  assert.deepEqual(
    classifyReleasedClaimRoute(
      { exitCode: 0, stdout: JSON.stringify(stale) },
      CLAIM,
      AGENT,
      WORKTREE,
      (path) => path,
    ),
    { ok: true, lineage: { kind: 'stale', branch: BRANCH } },
  );
  const wrongPath = JSON.parse(releasedRoute().stdout) as {
    evidence: {
      released_claim: unknown;
      local_worktree: { status: string; paths: string[] };
    };
  };
  wrongPath.evidence.local_worktree.paths = ['/work/other'];
  assert.equal(
    classifyReleasedClaimRoute(
      { exitCode: 0, stdout: JSON.stringify(wrongPath) },
      CLAIM,
      AGENT,
      WORKTREE,
      (path) => path,
    ).ok,
    false,
  );
  const ambiguous = JSON.parse(releasedRoute().stdout) as {
    evidence: {
      same_second_contenders: string[];
      later_competing_claim: unknown;
    };
  };
  ambiguous.evidence.same_second_contenders = [CLAIM];
  assert.equal(
    classifyReleasedClaimRoute(
      { exitCode: 0, stdout: JSON.stringify(ambiguous) },
      CLAIM,
      AGENT,
      WORKTREE,
      (path) => path,
    ).ok,
    false,
  );
  const competing = JSON.parse(releasedRoute().stdout) as {
    evidence: {
      same_second_contenders: string[];
      later_competing_claim: unknown;
    };
  };
  competing.evidence.later_competing_claim = { claim_id: 'other-claim' };
  assert.equal(
    classifyReleasedClaimRoute(
      { exitCode: 0, stdout: JSON.stringify(competing) },
      CLAIM,
      AGENT,
      WORKTREE,
      (path) => path,
    ).ok,
    false,
  );
});

test('released cleanup removes only the registered local worktree and branch', () => {
  const h = harness();
  const report = runF4WorktreeBranchSteps(
    input({ cleanupMode: 'released-claim', attestNoLiveSession: true }),
    h.deps,
  );
  assert.equal(report.cleanupMode, 'released-claim');
  assert.equal(report.status, 'complete');
  assert.equal(h.releasedRouteCalls.length, 3);
  assert.equal(h.lockCheckCalls.length, 3);
  assert.equal(
    h.gitCalls.some((call) => call.args[0] === 'fetch'),
    false,
  );
  assert.equal(
    h.gitCalls.some((call) => call.args[0] === 'switch'),
    false,
  );
  assert.equal(h.remoteCalls.length, 0);
  assert.equal(
    h.gitCalls.some(
      (call) =>
        call.args[0] === 'worktree' &&
        call.args[1] === 'remove' &&
        call.args[2] === WORKTREE,
    ),
    true,
  );
  assert.equal(
    h.gitCalls.some(
      (call) =>
        call.args[0] === 'branch' &&
        call.args[1] === '-d' &&
        call.args.includes(BRANCH),
    ),
    true,
  );
  assert.equal(
    h.gitCalls.some(
      (call) => call.args.includes('--force') || call.args.includes('-D'),
    ),
    false,
  );
});

test('released cleanup refuses missing lineage, active claims, mismatched locks, and missing attestation', () => {
  const noMarker = {
    exitCode: 0,
    stdout: JSON.stringify({
      state: 'unclaimed',
      action: 're_claim',
      reason: 'unclaimed',
      active_claim: null,
      evidence: {},
    }),
  };
  const active = {
    exitCode: 0,
    stdout: JSON.stringify({
      state: 'non_inheritable',
      action: 'stop',
      reason: 'active-claim-non-stale',
      active_claim: { agent_id: AGENT, claim_id: CLAIM, branch: BRANCH },
      evidence: {},
    }),
  };
  for (const route of [noMarker, active]) {
    const h = harness({ releasedRoutes: [route] });
    const report = runF4WorktreeBranchSteps(
      input({ cleanupMode: 'released-claim', attestNoLiveSession: true }),
      h.deps,
    );
    assert.equal(report.reason, 'released-lineage-unverified');
    assert.equal(
      h.gitCalls.some(
        (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
      ),
      false,
    );
  }

  const mismatchedLock = {
    exitCode: 0,
    stdout: JSON.stringify({
      present: true,
      holder: { claimId: 'other', agentId: AGENT },
    }),
  };
  const lockHarness = harness({ lockChecks: [mismatchedLock] });
  const lockReport = runF4WorktreeBranchSteps(
    input({ cleanupMode: 'released-claim', attestNoLiveSession: true }),
    lockHarness.deps,
  );
  assert.equal(lockReport.reason, 'claim-lock-mismatch');
  assert.equal(
    lockHarness.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );

  const unattested = harness();
  const attestationReport = runF4WorktreeBranchSteps(
    input({ cleanupMode: 'released-claim' }),
    unattested.deps,
  );
  assert.equal(attestationReport.reason, 'cleanup-attestation-required');
  assert.equal(unattested.releasedRouteCalls.length, 0);
  assert.equal(
    unattested.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
});

test('released cleanup keeps the worktree and preserved data when lineage changes after preservation', () => {
  const changedRoute = {
    exitCode: 0,
    stdout: JSON.stringify({
      state: 'unclaimed',
      reason: 'unclaimed',
      evidence: {},
    }),
  };
  const h = harness({
    releasedRoutes: [
      releasedRoute(),
      releasedRoute(),
      releasedRoute(),
      changedRoute,
    ],
    statusResults: [ok('!! node_modules/'), ok('!! node_modules/')],
  });
  const report = runF4WorktreeBranchSteps(
    input({ cleanupMode: 'released-claim', attestNoLiveSession: true }),
    h.deps,
  );
  assert.equal(report.reason, 'released-lineage-unverified');
  assert.equal(report.failedStep, null);
  // The re-check runs after preserve, so the phases that completed before it
  // are not listed as not run. Only removal and the branch step remain.
  assert.deepEqual(report.notRunSteps, ['remove', 'branch-remove']);
  assert.equal(h.renameCalls.length, 2);
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
  const heldLineage = report.steps.find(
    (step) => step.step === 'lineage-check' && step.status === 'held',
  );
  assert.match(heldLineage?.detail ?? '', /after preserving node_modules/u);
});

test('released cleanup reports a leftover branch when ordinary deletion refuses', () => {
  const h = harness({
    routes: [
      {
        match: (args) => args[0] === 'branch' && args[1] === '-d',
        result: fail('not fully merged'),
      },
      ...healthyRoutes(),
    ],
  });
  const report = runF4WorktreeBranchSteps(
    input({ cleanupMode: 'released-claim', attestNoLiveSession: true }),
    h.deps,
  );
  assert.equal(report.reason, 'released-branch-remains');
  assert.match(
    report.steps.find((step) => step.step === 'branch-remove')?.detail ?? '',
    /local branch .* remains/u,
  );
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'branch' && call.args[1] === '-D',
    ),
    false,
  );
});

test('released cleanup refuses a primary path spelled through an alias before any mutation', () => {
  const alias = '/work/primary-alias';
  const h = harness({
    realpath: (path) => (path === alias ? PRIMARY : path),
  });
  const report = runF4WorktreeBranchSteps(
    input({
      cleanupMode: 'released-claim',
      attestNoLiveSession: true,
      worktree: alias,
    }),
    h.deps,
  );

  assert.equal(report.status, 'hold');
  assert.equal(report.reason, 'inconsistent-worktree-state');
  assert.equal(h.releasedRouteCalls.length, 0);
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
  assert.equal(
    h.gitCalls.some((call) => call.args[0] === 'branch'),
    false,
  );
});

test('released lock classifier rejects absent and foreign locks', () => {
  assert.equal(classifyReleasedClaimLock(RELEASED_LOCK_OK, CLAIM, AGENT), true);
  assert.equal(
    classifyReleasedClaimLock(
      { exitCode: 0, stdout: JSON.stringify({ present: false }) },
      CLAIM,
      AGENT,
    ),
    false,
  );
});

test('a post-removal assert with matching markers completes and skips step 6', () => {
  const h = harness({
    claims: [claimOk(), claimOk(), claimOk(), claimOk(), postRemovalAssert()],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'complete');
  assert.equal(report.reason, null);
  assert.equal(
    report.steps.find(
      (entry) =>
        entry.step === 'claim-check' && entry.phase === 'before-step-6',
    )?.status,
    'passed',
  );
  assert.equal(
    report.steps.find((entry) => entry.step === 'step-6')?.status,
    'skipped',
  );
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    true,
  );
  assert.deepEqual(h.remoteCalls, []);
});

test('a post-removal assert still runs step 6 when delete_branch_on_merge is false', () => {
  const h = harness({
    autoDelete: false,
    claims: [claimOk(), claimOk(), claimOk(), claimOk(), postRemovalAssert()],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'complete');
  assert.deepEqual(h.remoteCalls, [
    `dry-run:${BRANCH}:${HEAD}`,
    `apply:${BRANCH}:${HEAD}`,
  ]);
});

test('a mismatched assert after removal still holds claim-lost and skips the remote delete', () => {
  const lost = {
    exitCode: 1,
    stdout: JSON.stringify({ state: 'non_inheritable', action: 'stop' }),
  };
  const h = harness({
    claims: [claimOk(), claimOk(), claimOk(), claimOk(), lost],
    autoDelete: false,
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'claim-lost');
  assert.equal(
    report.steps.find(
      (entry) =>
        entry.step === 'claim-check' && entry.phase === 'before-step-6',
    )?.status,
    'held',
  );
  assert.deepEqual(h.remoteCalls, []);
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    true,
  );
});

test('classifyPostRemovalClaimAssert holds when the unreadable list names another path', () => {
  const ownerEvidence = {
    worktree_identity: false,
    occupancy_probe: 'unreadable',
    occupancy_paths_match: null,
  };
  for (const paths of [
    [WORKTREE, '/tmp/other'],
    ['/tmp/other', WORKTREE],
    ['/tmp/other'],
  ]) {
    assert.deepEqual(
      classifyPostRemovalClaimAssert(
        postRemovalAssert({
          evidence: {
            owner_evidence: ownerEvidence,
            local_worktree: { status: 'unreadable', paths, reason: null },
          },
        }),
        CLAIM,
        AGENT,
        WORKTREE,
      ),
      { ok: false, code: 'owner-evidence-required' },
      `paths ${JSON.stringify(paths)} must hold`,
    );
  }
});

test('classifyPostRemovalClaimAssert holds when a later owner proof is not null', () => {
  const localWorktree = {
    status: 'unreadable',
    paths: [WORKTREE],
    reason: null,
  };
  for (const proofs of [
    { claim_lock_matches: false },
    { generated_tokens_match: true },
    { generated_tokens_match: false },
    { agent_and_branch_match: true },
    { agent_and_branch_match: false },
  ]) {
    assert.deepEqual(
      classifyPostRemovalClaimAssert(
        postRemovalAssert({
          evidence: {
            owner_evidence: {
              worktree_identity: false,
              claim_lock_matches: null,
              generated_tokens_match: null,
              agent_and_branch_match: null,
              occupancy_probe: 'unreadable',
              occupancy_paths_match: null,
              ...proofs,
            },
            local_worktree: localWorktree,
          },
        }),
        CLAIM,
        AGENT,
        WORKTREE,
      ),
      { ok: false, code: 'owner-evidence-required' },
      `proofs ${JSON.stringify(proofs)} must hold`,
    );
  }
});

test('classifyPostRemovalClaimAssert holds when a live match sits beside the unreadable path', () => {
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      postRemovalAssert({
        evidence: {
          owner_evidence: {
            worktree_identity: false,
            claim_lock_matches: null,
            generated_tokens_match: null,
            agent_and_branch_match: null,
            occupancy_probe: 'unreadable',
            occupancy_paths_match: null,
          },
          local_worktree: {
            status: 'unreadable',
            paths: [WORKTREE],
            reason: null,
            matchedPaths: ['/work/live-holder'],
          },
        },
      }),
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
});

test('a zero-exit post-removal envelope still holds after removal', () => {
  const kept = postRemovalAssert();
  const h = harness({
    autoDelete: false,
    claims: [
      claimOk(),
      claimOk(),
      claimOk(),
      claimOk(),
      { ...kept, exitCode: 0 },
    ],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'owner-evidence-required');
  assert.equal(
    report.steps.find(
      (entry) =>
        entry.step === 'claim-check' && entry.phase === 'before-step-6',
    )?.status,
    'held',
  );
  assert.deepEqual(h.remoteCalls, []);
});

test('the post-removal assert shape still holds before step 5 and does not remove the worktree', () => {
  const h = harness({
    claims: [claimOk(), claimOk(), claimOk(), postRemovalAssert()],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'owner-evidence-required');
  assert.equal(
    h.gitCalls.some(
      (call) => call.args[0] === 'worktree' && call.args[1] === 'remove',
    ),
    false,
  );
});

test('classifyPostRemovalClaimAssert keeps only the removed-path occupancy result', () => {
  assert.deepEqual(
    classifyPostRemovalClaimAssert(claimOk(), CLAIM, AGENT, WORKTREE),
    {
      ok: true,
      branch: BRANCH,
    },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(postRemovalAssert(), CLAIM, AGENT, WORKTREE),
    { ok: true, branch: BRANCH },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      { ...postRemovalAssert(), exitCode: 0 },
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      { ...postRemovalAssert(), exitCode: 2 },
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      postRemovalAssert({ action: 'keep' }),
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      postRemovalAssert({
        evidence: {
          owner_evidence: {
            worktree_identity: false,
            occupancy_probe: 'unreadable',
            occupancy_paths_match: false,
          },
        },
      }),
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      postRemovalAssert({ evidence: { owner_evidence: null } }),
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      postRemovalAssert({
        evidence: {
          owner_evidence: {
            worktree_identity: false,
            occupancy_probe: 'unreadable',
            occupancy_paths_match: null,
          },
          local_worktree: {
            status: 'occupied',
            paths: ['/tmp/other'],
            reason: null,
          },
        },
      }),
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      postRemovalAssert({
        evidence: {
          owner_evidence: {
            worktree_identity: false,
            occupancy_probe: 'unreadable',
            occupancy_paths_match: null,
          },
          local_worktree: { status: 'unreadable', paths: [], reason: null },
        },
      }),
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      postRemovalAssert({
        evidence: {
          owner_evidence: {
            worktree_identity: true,
            occupancy_probe: 'occupied',
            occupancy_paths_match: false,
          },
        },
      }),
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      {
        exitCode: 1,
        stdout: JSON.stringify({ state: 'non_inheritable', action: 'stop' }),
      },
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'claim-lost' },
  );
  assert.deepEqual(
    classifyPostRemovalClaimAssert(
      { exitCode: 1, stdout: '' },
      CLAIM,
      AGENT,
      WORKTREE,
    ),
    { ok: false, code: 'claim-lost' },
  );
});

test('classifyClaimAssert keeps owner_evidence_required distinct from claim-lost', () => {
  assert.deepEqual(classifyClaimAssert(claimOk(), CLAIM, AGENT), {
    ok: true,
    branch: BRANCH,
  });
  assert.deepEqual(
    classifyClaimAssert(
      { exitCode: 1, stdout: '{"state":"owner_evidence_required"}' },
      CLAIM,
      AGENT,
    ),
    { ok: false, code: 'owner-evidence-required' },
  );
  assert.deepEqual(
    classifyClaimAssert(
      { exitCode: 0, stdout: '{"state":"already_owned"' },
      CLAIM,
      AGENT,
    ),
    { ok: false, code: 'claim-lost' },
  );
  assert.deepEqual(classifyClaimAssert(claimOk(), 'other-claim', AGENT), {
    ok: false,
    code: 'claim-lost',
  });
});

test('classifyProofEnvelope accepts only the full proof values', () => {
  assert.equal(classifyProofEnvelope(proofProceed(), CLAIM).ok, true);
  assert.deepEqual(
    classifyProofEnvelope(proofProceed({ head: 'short' }), CLAIM),
    { ok: false, code: 'proof-unreadable' },
  );
  assert.deepEqual(
    classifyProofEnvelope({ exitCode: 1, stdout: '{"verdict":"post"}' }, CLAIM),
    { ok: false, code: 'proof-missing' },
  );
});

test('classifyPrimaryRefusal maps the two probed messages', () => {
  assert.deepEqual(
    classifyPrimaryRefusal('fatal: Not possible to fast-forward, aborting.'),
    { code: 'development-branch-diverged' },
  );
  assert.equal(classifyPrimaryRefusal('something else entirely'), null);
});

test('parseOverwrittenPaths reads the indented path lines after the header', () => {
  assert.deepEqual(
    parseOverwrittenPaths(
      'error: The following untracked working tree files would be overwritten by merge:\n\tign.txt\n\tdir/a b.txt\nPlease move or remove them before you merge.\n',
    ),
    ['ign.txt', 'dir/a b.txt'],
  );
});

test('the path helpers keep the walk inside the root', () => {
  assert.equal(isWithinRoot('/a/b', '/a/b/c'), true);
  assert.equal(isWithinRoot('/a/b', '/a/b'), true);
  assert.equal(isWithinRoot('/a/b', '/a/bc'), false);
  assert.equal(isWithinRoot('/a/b', '/a/b/../x'), false);
  assert.deepEqual(ancestorChain('/a/b/c'), ['/', '/a', '/a/b', '/a/b/c']);
  assert.deepEqual(parseNulList('x\0y\0\0'), ['x', 'y']);
});

const WORKTREE_GIT_DIR = '/repo/.git/worktrees/issue-worktree';
const SUBMODULE_FATAL =
  'fatal: working trees containing submodules cannot be moved or removed';

/** The healthy routes with a readable worktree git directory (#5434). */
function healthyWithGitDir(): Route[] {
  return [
    ...healthyRoutes(),
    {
      match: (a) => a[0] === '-C' && a[2] === 'rev-parse',
      result: ok(`${WORKTREE_GIT_DIR}\n`),
    },
  ];
}

/** Healthy routes up to the removal, then a refused submodule removal (#5225). */
function submoduleRemovalRoutes(revParse: GitResult): Route[] {
  return [
    ...healthyRoutes().slice(0, 10),
    {
      match: (a) => a[0] === 'worktree' && a[1] === 'remove',
      result: fail(SUBMODULE_FATAL),
    },
    {
      match: (a) => a[0] === '-C' && a[2] === 'rev-parse',
      result: revParse,
    },
  ];
}

/** The detail of the record that carries the refused removal (#5225). */
function removeStepDetail(report: {
  readonly steps: readonly {
    readonly reason: string | null;
    readonly detail: string | null;
  }[];
}): string {
  return (
    report.steps.find((step) => step.reason === 'worktree-remove-refused')
      ?.detail ?? ''
  );
}

test('a submodule refusal names the modules directory and the preserved root, with no --force and no §LWR route (#5225, #5434)', () => {
  // The fake filesystem keeps a source path after a rename, so the post-move
  // check cannot pass here. Marking the modules path unsafe stops the move
  // before any rename, which is the refusal this test is about (#5434).
  const h = harness({
    routes: submoduleRemovalRoutes(ok(`${WORKTREE_GIT_DIR}\n`)),
    directoryPrivacy: (path) =>
      path.endsWith('modules') ? 'unsafe' : 'private',
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'worktree-remove-refused');
  const detail = removeStepDetail(report);
  // The F4 path moves the modules/ directory itself (#5434). A refusal names the
  // path it could not move and the preserved root it would have used.
  assert.ok(detail.includes(`${WORKTREE_GIT_DIR}/modules`), detail);
  assert.ok(detail.includes('f4-preserved'), detail);
  assert.equal(detail.includes('§LWR'), false, detail);
  assert.equal(
    h.gitCalls.some((c) => c.args.includes('--force')),
    false,
  );
});

test('a submodule refusal with no modules directory keeps the generic detail (#5225)', () => {
  const h = harness({
    routes: submoduleRemovalRoutes(ok(`${WORKTREE_GIT_DIR}\n`)),
    lstat: (path) =>
      path === `${WORKTREE_GIT_DIR}/modules` ? 'absent' : 'directory',
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'worktree-remove-refused');
  const detail = removeStepDetail(report);
  assert.ok(detail.startsWith('git worktree remove refused:'), detail);
  assert.equal(detail.includes('§LWR'), false, detail);
});

test('a failed or empty rev-parse keeps the generic detail and does not throw (#5225)', () => {
  for (const revParse of [fail('fatal: not a git repository'), ok('')]) {
    const h = harness({ routes: submoduleRemovalRoutes(revParse) });
    const report = runF4WorktreeBranchSteps(input(), h.deps);
    assert.equal(report.reason, 'worktree-remove-refused');
    const detail = removeStepDetail(report);
    assert.ok(detail.startsWith('git worktree remove refused:'), detail);
    assert.equal(detail.includes('§LWR'), false, detail);
  }
});

test('a different removal fatal keeps the generic detail with no operator route (#5225)', () => {
  const h = harness({
    routes: [
      ...healthyRoutes().slice(0, 10),
      {
        match: (a) => a[0] === 'worktree' && a[1] === 'remove',
        result: fail('fatal: contains modified files'),
      },
      {
        match: (a) => a[0] === '-C' && a[2] === 'rev-parse',
        result: ok(`${WORKTREE_GIT_DIR}\n`),
      },
    ],
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'worktree-remove-refused');
  const detail = removeStepDetail(report);
  assert.ok(detail.includes('contains modified files'), detail);
  assert.equal(detail.includes('§LWR'), false, detail);
});

test('a populated submodule hold states that a later run does not remove the worktree (#5225)', () => {
  const report = runF4WorktreeBranchSteps(
    input(),
    harness({
      routes: [
        ...healthyRoutes().slice(0, 8),
        {
          match: (a) => a[0] === '-C' && a[2] === 'submodule',
          result: ok(` ${OTHER} vendor/lib (heads/main)\n`),
        },
      ],
    }).deps,
  );
  assert.equal(report.reason, 'submodule-worktree');
  assert.ok(
    (report.nextAction ?? '').includes(
      'A later run does not remove the worktree while the modules directory of its git directory remains.',
    ),
    report.nextAction ?? '',
  );
});

test('a released-claim submodule refusal names the modules directory too (#5225)', () => {
  const h = harness({
    routes: submoduleRemovalRoutes(ok(`${WORKTREE_GIT_DIR}\n`)),
  });
  const report = runF4WorktreeBranchSteps(
    input({ cleanupMode: 'released-claim', attestNoLiveSession: true }),
    h.deps,
  );
  assert.equal(report.cleanupMode, 'released-claim');
  assert.equal(report.reason, 'worktree-remove-refused');
  assert.ok(
    removeStepDetail(report).includes(`remains at ${WORKTREE_GIT_DIR}/modules`),
    removeStepDetail(report),
  );
});

test('a file or symlink at the modules path keeps the generic detail (#5225)', () => {
  for (const kind of ['file', 'symlink'] as const) {
    const h = harness({
      routes: submoduleRemovalRoutes(ok(`${WORKTREE_GIT_DIR}\n`)),
      lstat: (path) =>
        path === `${WORKTREE_GIT_DIR}/modules` ? kind : 'directory',
    });
    const report = runF4WorktreeBranchSteps(input(), h.deps);
    assert.equal(report.reason, 'worktree-remove-refused');
    const detail = removeStepDetail(report);
    assert.ok(detail.startsWith('git worktree remove refused:'), detail);
    assert.equal(detail.includes('§LWR'), false, `${kind}: ${detail}`);
  }
});

// The win32 holder check (#5363). The process reader is a fake. `winPath`
// gives each test path a drive-C form, so the containment check reads the same
// paths on any host. Every run here goes through the harness fakes only.

const CURRENT_SID = 'S-1-5-21-100-200-300-1001';
const OTHER_SID = 'S-1-5-21-100-200-300-2002';

/** A drive-C form of a test path, with Windows separators, on any host. */
function winPath(path: string): string {
  return `C:${path.replace(/^[A-Za-z]:/, '').replaceAll('/', '\\')}`;
}

function liveRecord(
  pid: number,
  directory: string | null,
  bitness: 32 | 64 = 64,
  ownerSid: string = CURRENT_SID,
): WindowsProcessRecord {
  return { pid, kind: 'live', bitness, ownerSid, directory, reason: null };
}

function deniedRecord(
  pid: number,
  ownerSid: string | null,
): WindowsProcessRecord {
  return {
    pid,
    kind: 'denied',
    bitness: null,
    ownerSid,
    directory: null,
    reason: null,
  };
}

function exitedRecord(pid: number): WindowsProcessRecord {
  return {
    pid,
    kind: 'exited',
    bitness: null,
    ownerSid: null,
    directory: null,
    reason: null,
  };
}

function errorRecord(pid: number, reason: string): WindowsProcessRecord {
  return {
    pid,
    kind: 'error',
    bitness: null,
    ownerSid: null,
    directory: null,
    reason,
  };
}

/** A reader that returns `records` for the current user. */
function readerOf(
  records: WindowsProcessRecord[],
): () => WindowsProcessRecords {
  return () => ({ currentSid: CURRENT_SID, records });
}

/** The git writes, directory changes, and remote deletes a run made. */
function mutations(h: Harness): string[] {
  return [
    ...h.events.filter((event) =>
      /^(git:(fetch|switch|worktree remove|branch )|git:-c merge\.|mkdir:|rename:)/u.test(
        event,
      ),
    ),
    ...h.remoteCalls,
  ];
}

/** The detail of the step-4 record, or an empty string. */
function step4Detail(report: F4WorktreeBranchReport): string {
  return report.steps.find((entry) => entry.step === 'step-4')?.detail ?? '';
}

/** A harness on win32 whose path fake maps every path to drive C. */
function winHarness(options: HarnessOptions = {}): Harness {
  return harness({ platform: 'win32', realpath: winPath, ...options });
}

const SRC = `${WORKTREE}/src`;

test('a live process inside the worktree stops the apply run before any mutation', () => {
  const h = winHarness({ processRecords: readerOf([liveRecord(4242, SRC)]) });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.status, 'hold');
  assert.equal(report.reason, 'worktree-holder');
  assert.equal(report.nextAction, NEXT_ACTIONS['worktree-holder']);
  assert.deepEqual(stepsOf(report), [
    'path-check:passed',
    'claim-check:passed',
    'proof-check:passed',
    'step-4:held',
  ]);
  assert.ok(step4Detail(report).includes(`pid 4242 at ${SRC}`));
  assert.deepEqual(mutations(h), []);
});

test('a dry run reports the same holder and mutates nothing', () => {
  const h = winHarness({ processRecords: readerOf([liveRecord(4242, SRC)]) });
  const report = runF4WorktreeBranchSteps(input({ apply: false }), h.deps);
  assert.equal(report.mode, 'dry-run');
  assert.equal(report.status, 'hold');
  assert.equal(report.reason, 'worktree-holder');
  assert.ok(step4Detail(report).includes(`pid 4242 at ${SRC}`));
  assert.deepEqual(mutations(h), []);
});

test('the holder check reads processes after the proof and before the fast-forward', () => {
  const h = winHarness({ processRecords: readerOf([exitedRecord(700)]) });
  runF4WorktreeBranchSteps(input(), h.deps);
  const read = h.events.indexOf('process-read');
  assert.ok(read >= 0, 'the reader is called');
  assert.ok(read < h.events.indexOf('git:fetch origin'));
});

test('a proof hold stops before the process reader is called', () => {
  const proof = {
    exitCode: 1,
    stdout: '',
    stderr:
      '--worktree /work/gone is not a worktree that git worktree list --porcelain registers for this repository\n',
  };
  const h = winHarness({
    proof,
    processRecords: readerOf([liveRecord(4242, SRC)]),
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'proof-worktree-missing');
  assert.equal(h.events.includes('process-read'), false);
});

test('a directory that differs from the worktree only in letter case is inside', () => {
  const upper = winPath(SRC).toUpperCase();
  const h = harness({
    platform: 'win32',
    realpath: (path) => (path === SRC ? upper : winPath(path)),
    processRecords: readerOf([liveRecord(4242, SRC)]),
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'worktree-holder');
});

test('a directory that differs from the worktree only in separator style is inside', () => {
  const forward = `${winPath(WORKTREE).replaceAll('\\', '/')}/src`;
  const h = harness({
    platform: 'win32',
    realpath: (path) => (path === SRC ? forward : winPath(path)),
    processRecords: readerOf([liveRecord(4242, SRC)]),
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'worktree-holder');
});

test('the worktree path itself is inside, and a sibling sharing its name start is not', () => {
  const same = winHarness({
    processRecords: readerOf([liveRecord(11, WORKTREE)]),
  });
  assert.equal(
    runF4WorktreeBranchSteps(input(), same.deps).reason,
    'worktree-holder',
  );

  const sibling = winHarness({
    processRecords: readerOf([liveRecord(12, `${WORKTREE}-2`)]),
  });
  const report = runF4WorktreeBranchSteps(input(), sibling.deps);
  assert.notEqual(report.reason, 'worktree-holder');
  assert.notEqual(report.reason, 'worktree-unknown');
  assert.ok(sibling.events.includes('git:fetch origin'));
});

test('a reader that throws stops the run as worktree-unknown, in both modes', () => {
  const throws = (): WindowsProcessRecords => {
    throw new Error('powershell exited 1');
  };
  for (const apply of [true, false]) {
    const h = winHarness({ processRecords: throws });
    const report = runF4WorktreeBranchSteps(input({ apply }), h.deps);
    assert.equal(report.reason, 'worktree-unknown');
    assert.equal(report.nextAction, NEXT_ACTIONS['worktree-unknown']);
    assert.ok(step4Detail(report).includes('the process reader failed'));
    assert.equal(step4Detail(report).includes('powershell exited'), false);
    assert.deepEqual(mutations(h), []);
  }
});

test('an error record stops the run as worktree-unknown and names its reason', () => {
  for (const apply of [true, false]) {
    const h = winHarness({
      processRecords: readerOf([errorRecord(77, 'OpenProcess failed')]),
    });
    const report = runF4WorktreeBranchSteps(input({ apply }), h.deps);
    assert.equal(report.reason, 'worktree-unknown');
    assert.ok(
      step4Detail(report).includes('pid 77 could not be read: OpenProcess'),
    );
    assert.deepEqual(mutations(h), []);
  }
});

test('a live 32-bit process with no directory is listed as not inspected and does not stop the dry run', () => {
  const h = winHarness({
    processRecords: readerOf([liveRecord(88, null, 32)]),
  });
  const report = runF4WorktreeBranchSteps(input({ apply: false }), h.deps);
  assert.notEqual(report.reason, 'worktree-unknown');
  assert.notEqual(report.reason, 'worktree-holder');
  assert.ok(
    step4Detail(report).includes(
      'pid 88 (live 32-bit process; directory not read)',
    ),
  );
  assert.deepEqual(mutations(h), []);
});

test('an empty process list or a missing reader result stops the run as worktree-unknown', () => {
  const empty = winHarness({ processRecords: readerOf([]) });
  const missing = winHarness({ processRecords: () => null as never });
  for (const h of [empty, missing]) {
    for (const apply of [true, false]) {
      const report = runF4WorktreeBranchSteps(input({ apply }), h.deps);
      assert.equal(report.reason, 'worktree-unknown');
    }
  }
  assert.deepEqual(mutations(empty), []);
  assert.deepEqual(mutations(missing), []);
});

test('a holder and a live 64-bit process with no directory stop as worktree-holder, and both are reported', () => {
  for (const apply of [true, false]) {
    const h = winHarness({
      processRecords: readerOf([
        liveRecord(4242, SRC),
        liveRecord(99, null, 64),
      ]),
    });
    const report = runF4WorktreeBranchSteps(input({ apply }), h.deps);
    assert.equal(report.reason, 'worktree-holder');
    assert.ok(step4Detail(report).includes(`pid 4242 at ${SRC}`));
    assert.ok(
      step4Detail(report).includes(
        'pid 99 is live with no directory, so its location cannot be checked',
      ),
    );
    assert.deepEqual(mutations(h), []);
  }
});

test('a live 64-bit process with no directory still stops the run as worktree-unknown', () => {
  for (const apply of [true, false]) {
    const h = winHarness({
      processRecords: readerOf([liveRecord(99, null, 64)]),
    });
    const report = runF4WorktreeBranchSteps(input({ apply }), h.deps);
    assert.equal(report.reason, 'worktree-unknown');
    assert.ok(
      step4Detail(report).includes(
        'pid 99 is live with no directory, so its location cannot be checked',
      ),
    );
    assert.deepEqual(mutations(h), []);
  }
});

test('a holder and a live 32-bit process in one result stop as worktree-holder, and both are reported', () => {
  for (const apply of [true, false]) {
    const h = winHarness({
      processRecords: readerOf([
        liveRecord(4242, SRC),
        liveRecord(88, null, 32),
      ]),
    });
    const report = runF4WorktreeBranchSteps(input({ apply }), h.deps);
    assert.equal(report.reason, 'worktree-holder');
    assert.ok(step4Detail(report).includes(`pid 4242 at ${SRC}`));
    assert.ok(
      step4Detail(report).includes(
        'pid 88 (live 32-bit process; directory not read)',
      ),
    );
    assert.deepEqual(mutations(h), []);
  }
});

test('a directory that realpath cannot resolve stops the run as worktree-unknown', () => {
  const realpath = (path: string): string => {
    if (path === SRC) {
      throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
    }
    return winPath(path);
  };
  const h = harness({
    platform: 'win32',
    realpath,
    processRecords: readerOf([liveRecord(4242, SRC)]),
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'worktree-unknown');
  assert.ok(
    step4Detail(report).includes(
      'the directory of pid 4242 cannot be resolved with realpath',
    ),
  );
  assert.deepEqual(mutations(h), []);
});

test('a directory that realpath resolves to a non-drive path stops the run as worktree-unknown', () => {
  const h = harness({
    platform: 'win32',
    realpath: (path) => (path === SRC ? '/work/issue-4370/src' : winPath(path)),
    processRecords: readerOf([liveRecord(4242, SRC)]),
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'worktree-unknown');
  assert.ok(
    step4Detail(report).includes(
      'the directory of pid 4242 cannot be resolved with realpath',
    ),
  );
});

test('a worktree path that realpath cannot resolve stops before the reader is called', () => {
  const h = harness({
    platform: 'win32',
    realpath: (path) => (path.endsWith('issue-4370') ? null : winPath(path)),
    processRecords: readerOf([liveRecord(4242, SRC)]),
  });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(report.reason, 'worktree-unknown');
  assert.ok(
    step4Detail(report).includes(
      'the worktree path cannot be resolved with realpath',
    ),
  );
  assert.equal(h.events.includes('process-read'), false);
});

test('a denied record owned by LocalSystem or by an unreadable owner is listed and does not stop', () => {
  const records = [deniedRecord(501, 'S-1-5-18'), deniedRecord(502, null)];
  const dry = winHarness({ processRecords: readerOf(records) });
  const dryReport = runF4WorktreeBranchSteps(input({ apply: false }), dry.deps);
  assert.ok(step4Detail(dryReport).includes('pid 501 (owner S-1-5-18)'));
  assert.ok(step4Detail(dryReport).includes('pid 502 (owner unreadable)'));
  assert.equal(
    dryReport.steps.find((entry) => entry.step === 'step-4')?.status,
    'would-run',
  );

  const applied = winHarness({ processRecords: readerOf(records) });
  runF4WorktreeBranchSteps(input(), applied.deps);
  assert.ok(applied.events.includes('git:fetch origin'));
});

test('a denied record owned by the current user is listed, and one of another account is not', () => {
  const h = winHarness({
    processRecords: readerOf([
      deniedRecord(601, CURRENT_SID),
      deniedRecord(602, OTHER_SID),
    ]),
  });
  const report = runF4WorktreeBranchSteps(input({ apply: false }), h.deps);
  const detail = step4Detail(report);
  assert.ok(detail.includes(`pid 601 (owner ${CURRENT_SID})`));
  assert.equal(detail.includes('pid 602'), false);
  assert.notEqual(report.reason, 'worktree-holder');
  assert.notEqual(report.reason, 'worktree-unknown');
});

test('exited records and live records outside the worktree leave the run as it is off win32', () => {
  const records = [exitedRecord(700), liveRecord(701, '/elsewhere/tool')];
  const onWin32 = winHarness({ processRecords: readerOf(records) });
  const control = harness({
    realpath: winPath,
    processRecords: readerOf(records),
  });
  const a = runF4WorktreeBranchSteps(input(), onWin32.deps);
  const b = runF4WorktreeBranchSteps(input(), control.deps);
  assert.notEqual(a.reason, 'worktree-holder');
  assert.notEqual(a.reason, 'worktree-unknown');
  assert.equal(a.status, b.status);
  assert.equal(a.reason, b.reason);
  assert.deepEqual(a.steps, b.steps);
  assert.deepEqual(
    onWin32.events.filter((event) => event !== 'process-read'),
    control.events,
  );
  assert.ok(onWin32.events.includes('git:fetch origin'));
});

test('off win32 the reader is not called, even with a live holder in the worktree', () => {
  const h = harness({ processRecords: readerOf([liveRecord(4242, SRC)]) });
  const report = runF4WorktreeBranchSteps(input(), h.deps);
  assert.equal(h.events.includes('process-read'), false);
  assert.notEqual(report.reason, 'worktree-holder');
  assert.ok(h.events.includes('git:fetch origin'));
});

test('the released-claim cleanup makes no process read, even on win32', () => {
  const h = winHarness({ processRecords: readerOf([liveRecord(4242, SRC)]) });
  runF4WorktreeBranchSteps(input({ cleanupMode: 'released-claim' }), h.deps);
  assert.equal(h.events.includes('process-read'), false);
});
