// idd-generated-from: src/scripts/f4-worktree-branch-steps.mts
//
// The scripts/f4-worktree-branch-steps.mjs copy is generated from the .mts
// source named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.
//
// F4 steps 4 to 6 (idd-merge.instructions.md), gated on the F4 head proof
// (docs/idd-resume-detail.md#f4-head-proof). The flow runs in this order:
// the no-follow path check, a claim check, the proof dry run, step 4 (the
// primary fast-forward), step 5 (preserve a lone ignored node_modules/ tree
// in a private per-user state destination, then remove the worktree and local
// branch), a second claim check, and step
// 6 (the remote branch). Each hold has a reason code and a next action. The
// flow never passes `--force`, never posts a proof, and writes only through
// the injected deps.
//
// This module performs no I/O. Every git call, filesystem probe, spawned
// helper, `gh` read, clone lock, and remote deletion arrives through
// {@link F4WorktreeBranchDeps}, so the flow runs against fakes in tests. The
// production wiring lives in f4-worktree-branch-cleanup.mts.

import { dirname, isAbsolute, join, resolve } from 'node:path';
import type { RemoteBranchDeleteVerdict } from './delete-remote-branch.mts';
import type { Reason } from './f4-head-proof-verdict.mts';
import {
  type LocalWorktreeRecord,
  parseLocalWorktreeList,
} from './local-worktree-occupancy.mts';
import {
  checkPreservationParents,
  createPreserveDestination,
  type DirectoryPrivacy,
  inspectPreserveDestination,
  isWithinRoot,
  type LstatKind,
  type PreservationParent,
  type PreserveDestinationResult,
} from './preserve-destination.mts';
import type { WindowsProcessRecords } from './windows-process-cwd.mts';
import { isWithinWin32Root } from './worktree-remnant-evidence.mts';

export type { DirectoryPrivacy, LstatKind };
export { isWithinRoot };

export interface GitResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

/** The exit status and stdout of one spawned helper. */
export interface SpawnedResult {
  readonly exitCode: number | null;
  readonly stdout: string;
  /** The helper's stderr, kept so a refusal can name its cause. */
  readonly stderr?: string;
}

/** The merged-PR proof values the marker dry run reports on `proceed`. */
export interface ProofValues {
  readonly pr: number;
  readonly claim: string;
  readonly branch: string;
  readonly branchTip: string;
  readonly merge: string;
  readonly head: string;
}

/** The decideBeforePost hold reasons: the dry run can return these. */
export type DecideBeforePostHold = Exclude<
  Reason,
  | 'reusable'
  | 'posted-confirmed'
  | 'posted-disagreed'
  | 'reread-failed'
  | 'reread-conflict'
  | 'reread-reusable'
  | 'post-unconfirmed'
>;

/** Action codes of delete-remote-branch that hold instead of succeeding. */
export type RemoteDeleteHold = Exclude<
  RemoteBranchDeleteVerdict['action'],
  'would-delete' | 'deleted' | 'already-absent'
>;

export type HoldCode =
  | 'claim-lost'
  | 'owner-evidence-required'
  | 'released-lineage-unverified'
  | 'claim-lock-mismatch'
  | 'cleanup-attestation-required'
  | 'released-branch-remains'
  | DecideBeforePostHold
  | 'proof-missing'
  | 'proof-unreadable'
  | 'proof-worktree-missing'
  | 'symlink-path'
  | 'fetch-failed'
  | 'lock-busy'
  | 'base-ref-unreadable'
  | 'primary-worktree-dirty'
  | 'primary-ignored-overwrite'
  | 'development-branch-in-use'
  | 'development-branch-diverged'
  | 'primary-update-failed'
  | 'inconsistent-worktree-state'
  | 'dirty-worktree'
  | 'submodule-worktree'
  | 'branch-tip-mismatch'
  | 'local-branch-unmerged-commits'
  | 'worktree-remove-refused'
  | 'modules-move-held'
  | 'worktree-holder'
  | 'worktree-unknown'
  | 'delete-setting-unreadable'
  | 'remote-delete-unreadable'
  | RemoteDeleteHold;

/** The step names, in the order the flow runs them. */
export type StepName =
  | 'path-check'
  | 'attestation-check'
  | 'lineage-check'
  | 'lock-check'
  | 'worktree-check'
  | 'preserve'
  | 'remove'
  | 'branch-remove'
  | 'claim-check'
  | 'proof-check'
  | 'step-4'
  | 'step-5'
  | 'step-6';

export type StepStatus =
  | 'passed'
  | 'done'
  | 'skipped'
  | 'would-run'
  | 'held'
  | 'failed';

export interface F4StepRecord {
  readonly step: StepName;
  /** For `claim-check` only: `before-step-4` or `before-step-6`. */
  readonly phase: string | null;
  readonly status: StepStatus;
  readonly reason: string | null;
  readonly nextAction: string | null;
  readonly detail: string | null;
}

export type F4ReportStatus = 'dry-run' | 'complete' | 'hold' | 'failed';

export interface F4WorktreeBranchReport {
  readonly protocolVersion: '1';
  readonly issueNumber: number;
  readonly cleanupMode: 'merged-pr' | 'released-claim';
  readonly mode: 'dry-run' | 'apply';
  readonly status: F4ReportStatus;
  readonly steps: readonly F4StepRecord[];
  readonly reason: string | null;
  readonly nextAction: string | null;
  readonly failedStep: StepName | null;
  readonly notRunSteps: readonly string[];
}

export interface F4WorktreeBranchInput {
  readonly issueNumber: number;
  readonly claimId: string;
  readonly agentId: string;
  readonly worktree: string;
  readonly primaryRoot: string;
  readonly apply: boolean;
  readonly cleanupMode?: 'merged-pr' | 'released-claim';
  readonly attestNoLiveSession?: boolean;
}

/** Every side effect and read the flow needs, injected by the caller. */
export interface F4WorktreeBranchDeps {
  readonly lstat: (path: string) => LstatKind;
  /** Stable identity of a real directory, read with no-follow semantics. */
  readonly directoryIdentity: (path: string) => string | null;
  readonly realpath: (path: string) => string | null;
  readonly stateRoot: string;
  readonly now: () => Date;
  /** Unpredictable path component for a worktree-local staging directory. */
  readonly temporaryId: () => string;
  readonly inspectDirectoryPrivacy: (path: string) => DirectoryPrivacy;
  /** Restrict an owned POSIX directory or verify its platform ACL. */
  readonly ensurePrivateDirectory: (path: string) => void;
  readonly mkdir: (path: string, mode: number) => void;
  readonly rename: (source: string, destination: string) => void;
  readonly git: (args: readonly string[], cwd: string) => GitResult;
  /** `resume-claim-routing --assert` for the claimed worktree. */
  readonly assertClaim: (worktree: string) => SpawnedResult;
  /** Fresh read-only routing evidence for a released or stale claim. */
  readonly releasedClaimCheck: () => SpawnedResult;
  /** Read-only inspection of the worktree-local claim lock. */
  readonly claimLockCheck: (worktree: string) => SpawnedResult;
  /** The marker command's dry run (never with `--apply`). */
  readonly proofDryRun: () => SpawnedResult;
  /** The base branch of the merged pull request, or null when unreadable. */
  readonly prBaseRef: (pr: number) => string | null;
  /** `delete_branch_on_merge` of the repository, or null when unreadable. */
  readonly deleteBranchOnMerge: () => boolean | null;
  readonly remoteDelete: (
    mode: 'dry-run' | 'apply',
    branch: string,
    expectedSha: string,
  ) => RemoteBranchDeleteVerdict | null;
  /** Runs `run` under the clone-scoped lock, or reports the lock as busy. */
  readonly withCloneLock: <T>(
    run: () => T,
  ) => { acquired: false } | { acquired: true; value: T };
  /** The host platform. The holder check (#5363) runs only on `win32`. */
  readonly platform: NodeJS.Platform;
  /**
   * The batch process reader of the holder check. It is called only on
   * `win32`, and a throw stops the run as worktree-unknown, never as a failure.
   */
  readonly readWindowsProcesses: () => WindowsProcessRecords;
}

const PLAN_ORDER: readonly string[] = [
  'path-check',
  'claim-check (before-step-4)',
  'proof-check',
  'step-4',
  'step-5',
  'claim-check (before-step-6)',
  'step-6',
];

/** The step each PLAN_ORDER entry belongs to, index for index. */
const PLAN_STEP_NAMES: readonly StepName[] = [
  'path-check',
  'claim-check',
  'proof-check',
  'step-4',
  'step-5',
  'claim-check',
  'step-6',
];

const DECIDE_BEFORE_POST_HOLDS: readonly string[] = [
  'claim-or-lock',
  'pr-state',
  'ref-read',
  'marker-read-failed',
  'branch-absent',
  'conflicting-marker',
  'watermark-unauthenticated',
  'claim-activation-unknown',
];

const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * The next action for each hold code the flow owns. The remote-delete codes
 * are not listed: their next action is the detail that delete-remote-branch
 * itself reports, as its own documentation directs.
 */
export const NEXT_ACTIONS: Readonly<
  Record<Exclude<HoldCode, RemoteDeleteHold>, string>
> = {
  'claim-lost':
    'Stop. The claim is not this session, or it could not be confirmed. Take no further mutation and report the handoff. Do not unclaim.',
  'owner-evidence-required':
    'Stop. The claim ID matches, but the independent owner evidence (the claim lock, the generated tokens, and the branch) does not. Restore the claimed worktree lock, or the operator decides.',
  'released-lineage-unverified':
    'Stop. Fresh routing does not prove one exact released or stale claim for this registered worktree. Preserve the worktree and branch for operator review.',
  'claim-lock-mismatch':
    'Stop. The worktree-local IDD lock is absent, malformed, or belongs to a different claim or agent. Preserve the worktree and branch for operator review.',
  'cleanup-attestation-required':
    'Stop. Apply mode requires the operator to explicitly attest that no session is live for this worktree. A claim marker or clean status is not that attestation.',
  'released-branch-remains':
    'Stop. The worktree was removed, but the local branch remains because ordinary deletion refused. Do not force-delete the branch; the operator reviews it.',
  'claim-or-lock':
    'Stop. The claim or its worktree lock is not this session. Take no further mutation and report the handoff.',
  'pr-state':
    'Do not post. The merged pull request could not be read or does not agree with itself. Read it again, then rerun this helper.',
  'ref-read':
    'Do not post. The local branch ref could not be read. Check the repository state, then rerun.',
  'marker-read-failed':
    'Do not post. The trusted markers of the issue could not be read. Rerun once the read succeeds.',
  'branch-absent':
    'The local branch ref is absent, and no trusted proof can stand without it. The operator checks the branch. Do not recreate it or guess its tip, and report.',
  'conflicting-marker':
    'Hold. A trusted proof for this claim conflicts with the live state or with another proof. The operator reviews the markers on the claimed issue. Do not post another proof.',
  'watermark-unauthenticated':
    'Hold. The review watermark for this claim cannot be authenticated. Rerun F4 step 2 after the review snapshot is recorded again.',
  'claim-activation-unknown':
    'Hold. The activation time of this claim cannot be read. The operator checks the claim record on the issue.',
  'proof-missing':
    'No trusted proof exists yet. If cleanup had candidates, rerun F4 step 3, whose gate posts the proof. Otherwise run the profile-selected post-idd-marker --type f4-head-proof command (see docs/idd-helper-scripts.md) with --target issue <issue-number>, --claim-id <claim-id>, --agent-id <agent-id>, and --worktree <issue-worktree-path> as a dry run, then add --apply on a post verdict, and rerun this helper.',
  'proof-unreadable':
    'Hold. The output of the marker dry run could not be read as a verdict. Rerun the dry run and inspect its stderr. Do not proceed.',
  'proof-worktree-missing':
    'Hold. The claimed worktree is no longer registered, so the proof dry run cannot read the proof. This run removed nothing. If step 5 already removed the worktree, the operator completes step 6 by hand with delete-remote-branch and the expected SHA when delete_branch_on_merge is false, and the session continues from step 7 after the operator confirms. Otherwise restore the worktree registration and rerun the removal helper.',
  'symlink-path':
    'Hold. A path in the worktree or above it is a symlink, or a tracked entry resolves outside the worktree. Nothing ran in that path. The operator inspects the symlink, then fixes or removes it.',
  'fetch-failed':
    'Hold. git fetch origin failed, and nothing changed. Check the network and the remote, then rerun.',
  'lock-busy':
    'Hold. Another session holds the clone-scoped lock. Rerun after it is released.',
  'base-ref-unreadable':
    'Hold. The base branch of the pull request could not be read as a valid branch name. Rerun. If it persists, the operator checks the pull request.',
  'primary-worktree-dirty':
    'Hold. Local changes in the primary worktree block the fast-forward. The operator cleans those paths (never stash or discard them), then reruns steps 4 to 6.',
  'primary-ignored-overwrite':
    'Hold. An ignored file in the primary worktree would be overwritten by the fast-forward. The operator moves that file outside the repository, then reruns steps 4 to 6.',
  'development-branch-in-use':
    'Hold. The development branch is checked out in another worktree, which the path in the detail names. Do not touch that worktree. The operator frees the branch, then reruns.',
  'development-branch-diverged':
    'Hold. The development branch cannot fast-forward to origin. Do not reset or rebase. The operator reconciles it.',
  'primary-update-failed':
    'Hold. The primary worktree update failed for a reason this helper does not classify. Nothing was removed. The operator inspects the primary worktree. Do not reset or stash.',
  'inconsistent-worktree-state':
    'Hold. The worktree path, its git registration, and the claim branch disagree, or git could not read them. Nothing was removed. The operator checks git worktree list and the claim.',
  'modules-move-held':
    'Hold. The worktree modules/ directory may already be at its preserved destination, or back at its original path, and the worktree may still be registered. The helper did not finish the removal. Keep any moved data, and do not delete it. The operator checks the destination and the detail, then reruns the helper.',
  'dirty-worktree':
    'Hold. The worktree holds untracked, modified, or ignored files. Nothing was removed. The helper moves only a lone ignored node_modules/ directory; when the detail says it did not move node_modules/, the F4 session preserves that directory by hand too. Preserve all other content outside the worktree, including reproducible configured-command output, then rerun.',
  'submodule-worktree':
    'Hold. The worktree holds a populated submodule. Nothing was removed. The F4 session preserves that content outside the worktree by hand. The operator then runs git -C <issue-worktree-path> submodule deinit --all with the worktree still registered, and the helper is rerun. A later run does not remove the worktree while the modules directory of its git directory remains.',
  'branch-tip-mismatch':
    'Hold. The local branch tip does not equal the proof branch tip, or the ref is missing while its worktree exists. Nothing was removed. The operator checks the branch state.',
  'local-branch-unmerged-commits':
    'Hold. git branch -d refused, and the local tip is not the proof head. The operator comments on the issue and makes a fresh claim check before any forced deletion; keep any node_modules/ destination named in the detail.',
  'worktree-remove-refused':
    'Failed. git worktree remove refused after the checks passed, so the worktree may be partly changed. The operator inspects it and keeps any node_modules/ destination named in the detail. A rerun reads the proof again and posts nothing.',
  'worktree-holder':
    'Hold. A process has its working directory inside the worktree, so git worktree remove would fail. Nothing was changed. The operator ends that process or moves its working directory outside the worktree, then reruns steps 4 to 6. The helper never ends a process.',
  'worktree-unknown':
    'Hold. The process check could not finish, so the helper cannot show that no process holds the worktree. Nothing was changed. The operator reads the detail, fixes the named cause (the process reader returned no result or no records, a 64-bit process with no directory, or a path that realpath cannot resolve), then reruns steps 4 to 6.',
  'delete-setting-unreadable':
    'Hold at step 6. delete_branch_on_merge could not be read as a boolean, and nothing remote was deleted. In a dry run nothing has changed, so rerun it once the setting is readable. In an applied run, steps 4 and 5 have already run. The operator first confirms by hand that delete_branch_on_merge is false: when it is true, step 6 is skipped, because GitHub deletes the branch on merge. Only when it is false does the operator complete step 6 by hand with delete-remote-branch and the expected SHA, and the session continues from step 7 after the operator confirms. Do not rerun an applied run.',
  'remote-delete-unreadable':
    'Hold at step 6. The output of the remote branch helper could not be read, and nothing remote was deleted. In a dry run nothing has changed, so rerun it. In an applied run, steps 4 and 5 have already run. The operator first confirms by hand that delete_branch_on_merge is false: when it is true, step 6 is skipped, because GitHub deletes the branch on merge. Only when it is false does the operator complete step 6 by hand with delete-remote-branch and the expected SHA, after reading its output, and the session continues from step 7 after the operator confirms. Do not rerun an applied run.',
};

/** Every ancestor of `target` from the filesystem root down to `target`. */
export function ancestorChain(target: string): string[] {
  const chain: string[] = [];
  let current = resolve(target);
  for (;;) {
    chain.unshift(current);
    const parent = dirname(current);
    if (parent === current) {
      break;
    }
    current = parent;
  }
  return chain;
}

/**
 * Parse the output of `git ls-files -z`, one NUL-terminated path per entry.
 * Empty fields are dropped.
 */
export function parseNulList(output: string): string[] {
  return output.split('\0').filter((entry) => entry.length > 0);
}

interface Hold {
  readonly code: HoldCode;
  readonly detail: string | null;
}

/** The fatal `git worktree remove` prints for a populated submodule (#5225). */
const SUBMODULE_REMOVAL_FATAL =
  'working trees containing submodules cannot be moved or removed';

/**
 * The leaf suffix that keeps a worktree `modules/` move apart from a
 * `node_modules/` move of the same issue and second (#5434).
 */
const MODULES_LEAF_SUFFIX = '-git-modules';

interface ModulesPlan {
  readonly source: string;
  readonly identity: string;
  readonly destination: string;
  readonly parents: readonly PreservationParent[];
}

type ModulesPlanResult =
  | { readonly kind: 'none' }
  | { readonly kind: 'hold'; readonly detail: string }
  // The git directory could not be read, so whether a modules/ directory
  // exists is unknown. A dry run notes this; apply refuses (#5434).
  | { readonly kind: 'unreadable'; readonly detail: string }
  | ({ readonly kind: 'plan' } & ModulesPlan);

/**
 * Read-only plan for the worktree-private `modules` directory of a
 * deinitialized submodule: `<worktree git dir>/modules` (#5434). Nothing is
 * written. `none` means the directory is absent, `hold` names why a move would
 * not be safe, and `plan` carries the verified source, its identity, and the
 * destination.
 */
function planModulesMove(
  deps: F4WorktreeBranchDeps,
  issueNumber: number,
  primary: string,
  worktree: string,
): ModulesPlanResult {
  // Every read in the planner is inside this guard, so an unreadable or
  // replaced path is a named hold, never an exception out of the cleanup
  // (#5434).
  try {
    return planModulesMoveUnguarded(deps, issueNumber, primary, worktree);
  } catch (error) {
    return {
      kind: 'hold',
      detail: `the helper did not move the worktree modules/ directory: a read failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

function planModulesMoveUnguarded(
  deps: F4WorktreeBranchDeps,
  issueNumber: number,
  primary: string,
  worktree: string,
): ModulesPlanResult {
  const hold = (detail: string): ModulesPlanResult => ({
    kind: 'hold',
    detail: `the helper did not move the worktree modules/ directory: ${detail}`,
  });
  const unreadable = (detail: string): ModulesPlanResult => ({
    kind: 'unreadable',
    detail: `the helper did not move the worktree modules/ directory: ${detail}`,
  });
  let gitDir: GitResult;
  try {
    gitDir = deps.git(
      ['-C', worktree, 'rev-parse', '--absolute-git-dir'],
      primary,
    );
  } catch (error) {
    return unreadable(
      `its git directory could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (gitDir.status !== 0) {
    return unreadable(
      `its git directory could not be read: ${gitDir.stderr.trim()}`,
    );
  }
  const gitDirPath = gitDir.stdout.trim();
  // An empty or relative answer would make the source a path relative to the
  // working directory, so it is treated as unreadable (#5434).
  if (gitDirPath === '' || !isAbsolute(gitDirPath)) {
    return unreadable(
      `its git directory could not be read: git printed ${JSON.stringify(gitDirPath)}`,
    );
  }
  const source = join(gitDirPath, 'modules');
  let kind: LstatKind;
  try {
    kind = deps.lstat(source);
  } catch (error) {
    return hold(
      `${source} could not be inspected: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (kind === 'absent') return { kind: 'none' };
  if (kind !== 'directory') return hold(`${source} is not a real directory`);
  // A read that throws is an unsafe move, not an exception out of the cleanup
  // (#5434). The identity is read here, before any write.
  let identity: string | null;
  try {
    identity = deps.directoryIdentity(source);
  } catch (error) {
    return hold(
      `the directory identity of ${source} could not be read: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  if (identity === null) {
    return hold(`the directory identity of ${source} could not be verified`);
  }
  try {
    if (deps.inspectDirectoryPrivacy(source) === 'unsafe') {
      return hold(`${source} is not owned and private`);
    }
  } catch {
    return hold(`${source} could not be checked for ownership and privacy`);
  }
  const listing = deps.git(['worktree', 'list', '--porcelain', '-z'], primary);
  if (listing.status !== 0) {
    return hold('git worktree list could not be read');
  }
  let records: LocalWorktreeRecord[];
  try {
    records = parseLocalWorktreeList(listing.stdout);
  } catch (error) {
    return hold(
      `the worktree list is malformed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  const sourceReal = deps.realpath(source) ?? resolve(source);
  const inside = records.find((entry) =>
    isWithinRoot(sourceReal, deps.realpath(entry.path) ?? resolve(entry.path)),
  );
  if (inside !== undefined) {
    return hold(
      `registered worktree ${inside.path} lies at or inside ${source}`,
    );
  }
  const destination = inspectPreserveDestination(
    deps,
    'f4-preserved',
    issueNumber,
    primary,
    records,
    MODULES_LEAF_SUFFIX,
  );
  if (destination.hold !== null) return hold(destination.hold);
  return {
    kind: 'plan',
    source,
    identity,
    destination: destination.destination,
    parents: destination.parents,
  };
}

/**
 * Restore a moved `modules/` directory to its original path when that path is
 * free and the identity still matches. Otherwise lock the worktree so that a
 * later cleanup cannot remove the recovery state (#5434). Never copies, never
 * deletes.
 */
function restoreOrLockModules(
  deps: F4WorktreeBranchDeps,
  primary: string,
  worktree: string,
  moved: string,
  source: string,
  identity: string,
  reason: string,
): { readonly restored: boolean; readonly detail: string } {
  let restored = false;
  let note: string;
  try {
    if (
      deps.lstat(moved) === 'directory' &&
      deps.directoryIdentity(moved) === identity &&
      deps.lstat(source) === 'absent'
    ) {
      deps.rename(moved, source);
      restored =
        deps.lstat(source) === 'directory' &&
        deps.directoryIdentity(source) === identity &&
        deps.lstat(moved) === 'absent';
      note = restored
        ? `the modules/ directory was restored to ${source}`
        : `the modules/ directory was moved back to ${source}, but that could not be verified`;
    } else {
      note = `the modules/ directory remains at ${moved}, because its original path is not free or its identity no longer matches`;
    }
  } catch (error) {
    note = `automatic restoration failed (${error instanceof Error ? error.message : String(error)}); the directory remains at ${moved}`;
  }
  if (restored) return { restored: true, detail: `${reason}; ${note}` };
  let lock: GitResult | null = null;
  try {
    lock = deps.git(
      [
        'worktree',
        'lock',
        '--reason',
        `F4 modules recovery required for worktree ${worktree}`,
        worktree,
      ],
      primary,
    );
  } catch {
    lock = null;
  }
  const lockNote =
    lock !== null && lock.status === 0
      ? 'the worktree was locked to keep the recovery state'
      : `the helper could not lock the worktree${lock === null ? '' : `: ${lock.stderr.trim()}`}`;
  return { restored: false, detail: `${reason}; ${note}; ${lockNote}` };
}

/**
 * True when the moved directory's real path lies strictly inside the verified
 * preserve root. A parent replaced before the rename would put it elsewhere,
 * and a path check before the rename cannot see that (#5434).
 */
function placedUnderPreserveRoot(
  deps: F4WorktreeBranchDeps,
  plan: ModulesPlan,
): boolean {
  const root = plan.parents[plan.parents.length - 1]?.path;
  if (root === undefined) return false;
  const rootReal = deps.realpath(root);
  const destinationReal = deps.realpath(plan.destination);
  return (
    rootReal !== null &&
    destinationReal !== null &&
    destinationReal !== rootReal &&
    isWithinRoot(rootReal, destinationReal)
  );
}

type ModulesMoveOutcome =
  | { readonly kind: 'removed'; readonly destination: string }
  | { readonly kind: 'refused'; readonly detail: string }
  | { readonly kind: 'held'; readonly detail: string };

/**
 * After `git worktree remove` is refused with the submodule fatal, move the
 * worktree-private `modules/` directory to a preserved location with a rename,
 * then remove the worktree once more without `--force` (#5434). The helper
 * never copies, never deletes, and never touches `.git/modules`.
 */
function moveModulesAndRemove(
  deps: F4WorktreeBranchDeps,
  issueNumber: number,
  primary: string,
  worktree: string,
  refusal: string,
): ModulesMoveOutcome {
  const plan = planModulesMove(deps, issueNumber, primary, worktree);
  if (plan.kind === 'none') {
    return {
      kind: 'refused',
      detail: 'no worktree modules/ directory was found to move',
    };
  }
  if (plan.kind === 'hold' || plan.kind === 'unreadable') {
    return { kind: 'refused', detail: plan.detail };
  }
  // The leaf stays absent until the rename (#5434). A rename onto an existing
  // directory fails on Windows, so only the parents are prepared here.
  let created: ReturnType<typeof createPreserveDestination>;
  try {
    created = createPreserveDestination(deps, plan.destination, plan.parents, {
      createLeaf: false,
    });
  } catch (error) {
    // A parent this call created stays in place, empty and owned by the user,
    // and nothing has been renamed (#5434).
    return {
      kind: 'refused',
      detail: `the helper did not move the worktree modules/ directory: the destination check failed: ${error instanceof Error ? error.message : String(error)}; any parent it created stays in place, empty`,
    };
  }
  if (created.hold !== null) {
    return {
      kind: 'refused',
      detail: `the helper did not move the worktree modules/ directory: ${created.hold}`,
    };
  }
  try {
    if (
      deps.lstat(plan.source) !== 'directory' ||
      deps.directoryIdentity(plan.source) !== plan.identity
    ) {
      // Nothing was renamed, but the directory no longer matches the inspection,
      // so the run holds and names the path (#5434).
      return {
        kind: 'held',
        detail: `the helper did not move the worktree modules/ directory: ${plan.source} changed after inspection; nothing was renamed`,
      };
    }
    // The leaf is rechecked immediately before the rename. If something now
    // occupies it, nothing is renamed and the run refuses (#5434).
    if (deps.lstat(plan.destination) !== 'absent') {
      return {
        kind: 'refused',
        detail: `the helper did not move the worktree modules/ directory: ${plan.destination} is occupied before the rename; nothing was renamed`,
      };
    }
    // The parents are checked again immediately before the rename, after the
    // leaf check, so a parent replaced since the preparation refuses before
    // anything moves (#5434). A path check narrows the window but cannot close
    // it; the landing check after the rename covers what it cannot see.
    const parentsNow = checkPreservationParents(
      deps,
      new Map(created.parents.map(({ path, identity }) => [path, identity])),
    );
    if (parentsNow !== null) {
      return {
        kind: 'refused',
        detail: `the helper did not move the worktree modules/ directory: ${parentsNow}`,
      };
    }
    deps.rename(plan.source, plan.destination);
  } catch (error) {
    let stillThere: boolean;
    try {
      stillThere =
        deps.lstat(plan.source) === 'directory' &&
        deps.directoryIdentity(plan.source) === plan.identity;
    } catch {
      stillThere = false;
    }
    if (stillThere) {
      // The rename failed and the source is still in place, so nothing moved.
      // That is a hold that names the path, not a plain removal refusal (#5434).
      return {
        kind: 'held',
        detail: `the helper did not move the worktree modules/ directory: the rename of ${plan.source} to ${plan.destination} failed:${error instanceof Error ? error.message : String(error)}`,
      };
    }
    const restoration = restoreOrLockModules(
      deps,
      primary,
      worktree,
      plan.destination,
      plan.source,
      plan.identity,
      `rename to ${plan.destination} failed after the source left its path`,
    );
    return { kind: 'held', detail: restoration.detail };
  }
  let landed: boolean;
  try {
    landed =
      deps.lstat(plan.destination) === 'directory' &&
      deps.directoryIdentity(plan.destination) === plan.identity &&
      deps.lstat(plan.source) === 'absent' &&
      placedUnderPreserveRoot(deps, plan);
  } catch {
    landed = false;
  }
  if (!landed) {
    return {
      kind: 'held',
      detail: restoreOrLockModules(
        deps,
        primary,
        worktree,
        plan.destination,
        plan.source,
        plan.identity,
        'the moved directory did not verify at its destination',
      ).detail,
    };
  }
  try {
    deps.ensurePrivateDirectory(plan.destination);
  } catch (error) {
    return {
      kind: 'held',
      detail: restoreOrLockModules(
        deps,
        primary,
        worktree,
        plan.destination,
        plan.source,
        plan.identity,
        `the moved directory could not be secured: ${error instanceof Error ? error.message : String(error)}`,
      ).detail,
    };
  }
  // The parents are checked again before the second removal, so a replaced
  // parent restores the directory or holds before anything is removed (#5434).
  const parentsBeforeRetry = checkPreservationParents(
    deps,
    new Map(created.parents.map(({ path, identity }) => [path, identity])),
  );
  if (parentsBeforeRetry !== null) {
    return {
      kind: 'held',
      detail: restoreOrLockModules(
        deps,
        primary,
        worktree,
        plan.destination,
        plan.source,
        plan.identity,
        parentsBeforeRetry,
      ).detail,
    };
  }
  const retry = deps.git(['worktree', 'remove', worktree], primary);
  if (retry.status === 0) {
    return { kind: 'removed', destination: plan.destination };
  }
  const restoration = restoreOrLockModules(
    deps,
    primary,
    worktree,
    plan.destination,
    plan.source,
    plan.identity,
    `the second git worktree remove was refused: ${retry.stderr.trim()} (after: ${refusal.trim()})`,
  );
  return restoration.restored
    ? { kind: 'refused', detail: restoration.detail }
    : { kind: 'held', detail: restoration.detail };
}

/**
 * The detail for a refused `git worktree remove` (#5225). After a populated
 * submodule is deinitialized, the worktree's `modules` directory can remain, and a
 * later run does not remove the worktree while it does. That case names the
 * full path and the operator route (§LWR step 4 of idd-resume-detail.md). Only
 * that refusal costs an extra git call. Any failure to find the directory
 * keeps the generic detail, so no exception escapes after the refusal, and
 * nothing is deleted here.
 */
function worktreeRemoveRefusalDetail(
  deps: F4WorktreeBranchDeps,
  worktree: string,
  primary: string,
  stderr: string,
): string {
  const generic = `git worktree remove refused: ${stderr.trim()}`;
  if (!stderr.includes(SUBMODULE_REMOVAL_FATAL)) return generic;
  try {
    const gitDir = deps.git(
      ['-C', worktree, 'rev-parse', '--absolute-git-dir'],
      primary,
    );
    const dir = gitDir.status === 0 ? gitDir.stdout.trim() : '';
    if (dir === '') return generic;
    const modules = join(dir, 'modules');
    // Only a real directory names the cause. A file or symlink at that path
    // would otherwise send the operator to a forced removal for nothing.
    if (deps.lstat(modules) !== 'directory') return generic;
    return `${generic}; the modules directory of the worktree git directory remains at ${modules}, so a rerun does not remove the worktree. The operator route is the operator's own forced removal in §LWR step 4 of docs/idd-resume-detail.md, after preservation; the F4 session never runs it`;
  } catch {
    return generic;
  }
}

interface FlowError {
  readonly kind: 'failed';
  readonly detail: string;
  /** A hold code that names the failure, when the flow has one. */
  readonly code?: 'worktree-remove-refused';
}

/**
 * Classify the output of `resume-claim-routing --assert`. Only an
 * `already_owned` verdict with the `claim-id-match` reason, for this claim
 * and this agent, proceeds. `owner_evidence_required` is its own code. Any
 * other state, and any output that does not parse, is `claim-lost`.
 */
export function classifyClaimAssert(
  raw: SpawnedResult,
  claimId: string,
  agentId: string,
): { ok: true; branch: string } | { ok: false; code: HoldCode } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return { ok: false, code: 'claim-lost' };
  }
  const routing = parsed as {
    state?: unknown;
    action?: unknown;
    reason?: unknown;
    claim_id_checked?: unknown;
    active_claim?: { agent_id?: unknown; claim_id?: unknown; branch?: unknown };
  };
  if (routing.state === 'owner_evidence_required') {
    return { ok: false, code: 'owner-evidence-required' };
  }
  const active = routing.active_claim;
  if (
    raw.exitCode === 0 &&
    routing.state === 'already_owned' &&
    routing.action === 'keep' &&
    routing.reason === 'claim-id-match' &&
    routing.claim_id_checked === claimId &&
    active?.claim_id === claimId &&
    active?.agent_id === agentId &&
    typeof active?.branch === 'string'
  ) {
    return { ok: true, branch: active.branch };
  }
  return { ok: false, code: 'claim-lost' };
}

/**
 * The claim check after an applied step 5. The worktree path is already
 * gone, so `resume-claim-routing --assert --worktree <removed>` can return
 * `owner_evidence_required` while the issue markers still match: a prunable
 * record for that path makes the occupancy probe unreadable, and the path
 * has no worktree identity. That result is kept only when the assert exited
 * 1 with `action: stop`, the same contract as every other stop verdict,
 * and `occupancy_paths_match` is exactly null. That field is null unless
 * the probe is occupied, so a boolean here is an inconsistent envelope. The
 * later owner proofs (`claim_lock_matches`, `generated_tokens_match`,
 * `agent_and_branch_match`) must also be exactly null, because the helper
 * stops evaluating after the first failed proof.
 * An `unreadable` probe must list only the removed worktree path, and any
 * other listed path holds; an `absent` probe must list no paths. A zero exit,
 * any other action, a mismatched claim, an unreadable assert, or a live
 * occupied worktree is not kept. Checks before step 5 keep
 * {@link classifyClaimAssert}. Observed 2026-11-21 on host win32 during
 * cleanup of issue #5290 (PR #5296), recorded in issue #5299.
 */
export function classifyPostRemovalClaimAssert(
  raw: SpawnedResult,
  claimId: string,
  agentId: string,
  worktree: string,
): { ok: true; branch: string } | { ok: false; code: HoldCode } {
  const ordinary = classifyClaimAssert(raw, claimId, agentId);
  if (ordinary.ok) return ordinary;
  const kept = readPostRemovalKeep(raw, claimId, agentId, worktree);
  return kept ?? ordinary;
}

function localPathsAgree(
  probe: unknown,
  paths: unknown,
  worktree: string,
): boolean {
  if (
    !Array.isArray(paths) ||
    paths.some((entry) => typeof entry !== 'string')
  ) {
    return false;
  }
  if (probe === 'absent') return paths.length === 0;
  if (probe !== 'unreadable') return false;
  // Only the removed worktree's own record may stay unreadable. Any other
  // listed path is an unrelated, ambiguous registration, so hold on it.
  const [only] = paths;
  return (
    paths.length === 1 &&
    typeof only === 'string' &&
    canonicalPathKey(only, () => null) ===
      canonicalPathKey(worktree, () => null)
  );
}

function readPostRemovalKeep(
  raw: SpawnedResult,
  claimId: string,
  agentId: string,
  worktree: string,
): { ok: true; branch: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object') return null;
  const routing = parsed as {
    state?: unknown;
    action?: unknown;
    reason?: unknown;
    claim_id_checked?: unknown;
    active_claim?: { agent_id?: unknown; claim_id?: unknown; branch?: unknown };
    evidence?: {
      owner_evidence?: {
        worktree_identity?: unknown;
        claim_lock_matches?: unknown;
        generated_tokens_match?: unknown;
        agent_and_branch_match?: unknown;
        occupancy_probe?: unknown;
        occupancy_paths_match?: unknown;
      } | null;
      local_worktree?: unknown;
    };
  };
  const active = routing.active_claim;
  const owner = routing.evidence?.owner_evidence;
  const local = routing.evidence?.local_worktree;
  const localRecord =
    local !== null && typeof local === 'object'
      ? (local as { status?: unknown; paths?: unknown; matchedPaths?: unknown })
      : null;
  if (
    raw.exitCode !== 1 ||
    owner === undefined ||
    owner === null ||
    routing.state !== 'owner_evidence_required' ||
    routing.action !== 'stop' ||
    routing.reason !== 'claim-id-match-without-independent-owner-evidence' ||
    routing.claim_id_checked !== claimId ||
    active?.claim_id !== claimId ||
    active?.agent_id !== agentId ||
    typeof active?.branch !== 'string' ||
    owner.worktree_identity !== false ||
    (owner.occupancy_probe !== 'unreadable' &&
      owner.occupancy_probe !== 'absent') ||
    owner.occupancy_paths_match !== null ||
    owner.claim_lock_matches !== null ||
    owner.generated_tokens_match !== null ||
    owner.agent_and_branch_match !== null ||
    localRecord === null ||
    localRecord.status !== owner.occupancy_probe ||
    // A live holder beside the unreadable record is a second worktree on the
    // claim branch, so the removed path alone cannot prove sole occupancy.
    localRecord.matchedPaths !== undefined ||
    !localPathsAgree(owner.occupancy_probe, localRecord.paths, worktree)
  ) {
    return null;
  }
  return { ok: true, branch: active.branch };
}

export interface ReleasedClaimLineage {
  readonly kind: 'released' | 'stale';
  readonly branch: string;
}

/**
 * The comparison key for one filesystem path: its real location when it can be
 * read, folded to lower case on Windows, where paths are case-insensitive. Two
 * spellings of one directory must map to the same key before any identity
 * check, or a differently cased primary path could pass as "not the primary".
 */
export function canonicalPathKey(
  path: string,
  realpath: (path: string) => string | null,
): string {
  const resolved = realpath(path) ?? resolve(path);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Accept only a fresh released/stale route whose sole local occupant is the
 * requested worktree and whose trusted claim fields exactly match the caller.
 */
export function classifyReleasedClaimRoute(
  raw: SpawnedResult,
  claimId: string,
  agentId: string,
  worktree: string,
  realpath: (path: string) => string | null = () => null,
): { ok: true; lineage: ReleasedClaimLineage } | { ok: false } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return { ok: false };
  }
  const routing = parsed as {
    state?: unknown;
    action?: unknown;
    reason?: unknown;
    active_claim?: {
      agent_id?: unknown;
      claim_id?: unknown;
      branch?: unknown;
    } | null;
    evidence?: {
      released_claim?: {
        agent_id?: unknown;
        claim_id?: unknown;
        branch?: unknown;
      };
      local_worktree?: { status?: unknown; paths?: unknown };
      same_second_contenders?: unknown;
      later_competing_claim?: unknown;
    };
  };
  const local = routing.evidence?.local_worktree;
  if (
    raw.exitCode !== 0 ||
    routing.state !== 'local_worktree_occupied' ||
    routing.action !== 'stop' ||
    !Array.isArray(local?.paths) ||
    local.status !== 'occupied' ||
    local.paths.length !== 1 ||
    typeof local.paths[0] !== 'string' ||
    !Array.isArray(routing.evidence?.same_second_contenders) ||
    routing.evidence.same_second_contenders.length !== 0 ||
    routing.evidence.later_competing_claim !== null
  ) {
    return { ok: false };
  }
  if (
    canonicalPathKey(local.paths[0], realpath) !==
    canonicalPathKey(worktree, realpath)
  ) {
    return { ok: false };
  }

  if (
    routing.reason === 'released-claim-local-worktree-occupied' &&
    routing.evidence?.released_claim?.claim_id === claimId &&
    routing.evidence.released_claim.agent_id === agentId &&
    typeof routing.evidence.released_claim.branch === 'string'
  ) {
    return {
      ok: true,
      lineage: {
        kind: 'released',
        branch: routing.evidence.released_claim.branch,
      },
    };
  }
  if (
    routing.reason === 'stale-claim-local-worktree-occupied' &&
    routing.active_claim?.claim_id === claimId &&
    routing.active_claim.agent_id === agentId &&
    typeof routing.active_claim.branch === 'string'
  ) {
    return {
      ok: true,
      lineage: { kind: 'stale', branch: routing.active_claim.branch },
    };
  }
  return { ok: false };
}

/** Require a well-formed local lock owned by exactly the expected lineage. */
export function classifyReleasedClaimLock(
  raw: SpawnedResult,
  claimId: string,
  agentId: string,
): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return false;
  }
  const result = parsed as {
    present?: unknown;
    malformed?: unknown;
    holder?: { claimId?: unknown; agentId?: unknown };
  };
  return (
    raw.exitCode === 0 &&
    result.present === true &&
    result.malformed !== true &&
    result.holder?.claimId === claimId &&
    result.holder.agentId === agentId
  );
}

/**
 * Classify the marker command's dry-run envelope. `proceed` must carry the
 * full proof values for this claim and reason `reusable`. `post` means no
 * proof exists yet. `hold` and `stop` keep their own reason code when it is
 * one the dry run can return. Anything else is unreadable.
 */
export function classifyProofEnvelope(
  raw: SpawnedResult,
  claimId: string,
):
  | {
      ok: true;
      values: ProofValues;
    }
  | { ok: false; code: HoldCode; detail?: string | null } {
  const firstStderrLine = (raw.stderr ?? '').trim().split('\n')[0] || null;
  // The dry run refuses an unregistered worktree on stderr, with no stdout.
  if (
    raw.stdout.trim() === '' &&
    /registers for this repository/u.test(raw.stderr ?? '')
  ) {
    return {
      ok: false,
      code: 'proof-worktree-missing',
      detail: firstStderrLine,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.stdout);
  } catch {
    return { ok: false, code: 'proof-unreadable', detail: firstStderrLine };
  }
  const envelope = parsed as {
    verdict?: unknown;
    reason?: unknown;
    proof?: {
      pr?: unknown;
      claim?: unknown;
      branch?: unknown;
      branchTip?: unknown;
      merge?: unknown;
      head?: unknown;
    };
  };
  if (envelope.verdict === 'post') {
    return { ok: false, code: 'proof-missing' };
  }
  if (envelope.verdict === 'proceed') {
    // The marker contract exits 0 for proceed. Any other status is untrusted.
    if (raw.exitCode !== 0) {
      return { ok: false, code: 'proof-unreadable', detail: firstStderrLine };
    }
    const proof = envelope.proof;
    if (
      envelope.reason !== 'reusable' ||
      typeof proof?.pr !== 'number' ||
      proof.claim !== claimId ||
      typeof proof.branch !== 'string' ||
      typeof proof.branchTip !== 'string' ||
      typeof proof.merge !== 'string' ||
      typeof proof.head !== 'string' ||
      !FULL_SHA.test(proof.branchTip) ||
      !FULL_SHA.test(proof.merge) ||
      !FULL_SHA.test(proof.head)
    ) {
      return { ok: false, code: 'proof-unreadable' };
    }
    return {
      ok: true,
      values: {
        pr: proof.pr,
        claim: proof.claim,
        branch: proof.branch,
        branchTip: proof.branchTip,
        merge: proof.merge,
        head: proof.head,
      },
    };
  }
  if (
    (envelope.verdict === 'hold' || envelope.verdict === 'stop') &&
    typeof envelope.reason === 'string' &&
    DECIDE_BEFORE_POST_HOLDS.includes(envelope.reason)
  ) {
    return {
      ok: false,
      code: envelope.reason as DecideBeforePostHold,
    };
  }
  return { ok: false, code: 'proof-unreadable' };
}

/** Classify a refused `git merge --ff-only` or `git switch` by its output. */
export function classifyPrimaryRefusal(
  text: string,
): { code: 'primary-worktree-dirty' | 'development-branch-diverged' } | null {
  if (text.includes('Not possible to fast-forward')) {
    return { code: 'development-branch-diverged' };
  }
  if (text.includes('Your local changes to the following files')) {
    return { code: 'primary-worktree-dirty' };
  }
  return null;
}

/** The paths git names after an untracked-overwrite refusal. */
export function parseOverwrittenPaths(text: string): string[] {
  const lines = text.split(/\r?\n/u);
  const start = lines.findIndex((line) =>
    line.includes('untracked working tree files would be overwritten'),
  );
  if (start < 0) {
    return [];
  }
  const paths: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (!line.startsWith('\t')) {
      break;
    }
    const path = line.slice(1).trim();
    if (path.length > 0) {
      paths.push(path);
    }
  }
  return paths;
}

function stepRecord(
  step: StepName,
  status: StepStatus,
  extras: Partial<
    Pick<F4StepRecord, 'phase' | 'reason' | 'nextAction' | 'detail'>
  > = {},
): F4StepRecord {
  return {
    step,
    phase: extras.phase ?? null,
    status,
    reason: extras.reason ?? null,
    nextAction: extras.nextAction ?? null,
    detail: extras.detail ?? null,
  };
}

/** The next action for a hold, from the catalog or the remote helper. */
function nextActionFor(hold: Hold): string {
  if (hold.code in NEXT_ACTIONS) {
    return NEXT_ACTIONS[hold.code as Exclude<HoldCode, RemoteDeleteHold>];
  }
  return (
    hold.detail ??
    'Hold. Follow the delete-remote-branch documentation for this action.'
  );
}

/**
 * Run F4 steps 4 to 6 in order, stopping at the first hold or failure. An
 * exception from a dependency is not thrown: it becomes a failed report that
 * names the step it interrupted and the steps not yet run.
 */
export function runF4WorktreeBranchSteps(
  input: F4WorktreeBranchInput,
  deps: F4WorktreeBranchDeps,
): F4WorktreeBranchReport {
  if (input.cleanupMode === 'released-claim') {
    return runReleasedClaimCleanup(input, deps);
  }
  const steps: F4StepRecord[] = [];
  try {
    return runPlan(input, deps, steps);
  } catch (error) {
    const completed = Math.max(-1, ...steps.map(planIndexOf));
    const failing = Math.min(completed + 1, PLAN_STEP_NAMES.length - 1);
    const failedStep = PLAN_STEP_NAMES[failing] as StepName;
    const detail = error instanceof Error ? error.message : String(error);
    steps.push(
      stepRecord(failedStep, 'failed', {
        reason: 'failed',
        nextAction:
          'Failed. Inspect the state named in the detail. Nothing else ran, and a rerun reads the proof again and posts nothing.',
        detail,
      }),
    );
    return {
      protocolVersion: '1',
      issueNumber: input.issueNumber,
      cleanupMode: 'merged-pr',
      mode: input.apply ? 'apply' : 'dry-run',
      status: 'failed',
      steps,
      reason: 'failed',
      nextAction: detail,
      failedStep,
      notRunSteps: PLAN_ORDER.slice(failing + 1),
    };
  }
}

/** The plan index that a completed step record stands for. */
function planIndexOf(entry: F4StepRecord): number {
  switch (entry.step) {
    case 'attestation-check':
      return 1;
    case 'lineage-check':
      return 2;
    case 'lock-check':
      return 3;
    case 'worktree-check':
      return 4;
    case 'preserve':
      return 5;
    case 'remove':
      return 6;
    case 'branch-remove':
      return 7;
    case 'path-check':
      return 0;
    case 'claim-check':
      return entry.phase === 'before-step-6' ? 5 : 1;
    case 'proof-check':
      return 2;
    case 'step-4':
      return 3;
    case 'step-5':
      return 4;
    case 'step-6':
      return 6;
  }
}

const RELEASED_CLEANUP_ORDER = [
  'path-check',
  'attestation-check',
  'lineage-check',
  'lock-check',
  'worktree-check',
  'preserve',
  'remove',
  'branch-remove',
] as const;

/**
 * Remove only a worktree whose exact released or stale lineage is freshly
 * proven. This path is deliberately local-only: no primary fast-forward,
 * F4 head proof, or remote branch deletion is part of released cleanup.
 */
function runReleasedClaimCleanup(
  input: F4WorktreeBranchInput,
  deps: F4WorktreeBranchDeps,
): F4WorktreeBranchReport {
  const mode = input.apply ? 'apply' : 'dry-run';
  const primary = resolve(input.primaryRoot);
  const worktree = resolve(input.worktree);
  const steps: F4StepRecord[] = [];
  let currentStep: StepName = 'path-check';

  // `orderedAt` names the phase whose position in the order decides which
  // steps have not run. It differs from `failedStep` when a repeated check
  // fails later in the flow, such as the lineage re-check after preservation:
  // a check at its first occurrence would wrongly list completed phases as
  // not run.
  const finish = (
    status: F4ReportStatus,
    failedStep: StepName | null,
    reason: string | null,
    nextAction: string | null,
    orderedAt: StepName | null = failedStep,
  ): F4WorktreeBranchReport => {
    const index =
      orderedAt === null
        ? -1
        : RELEASED_CLEANUP_ORDER.indexOf(
            orderedAt as (typeof RELEASED_CLEANUP_ORDER)[number],
          );
    return {
      protocolVersion: '1',
      issueNumber: input.issueNumber,
      cleanupMode: 'released-claim',
      mode,
      status,
      steps,
      reason,
      nextAction,
      failedStep: status === 'failed' ? failedStep : null,
      notRunSteps:
        status === 'complete' || status === 'dry-run'
          ? []
          : RELEASED_CLEANUP_ORDER.slice(index + 1),
    };
  };

  const stop = (
    step: StepName,
    code: HoldCode,
    detail: string | null = null,
    status: 'hold' | 'failed' = 'hold',
    orderedAt: StepName | null = step,
  ): F4WorktreeBranchReport => {
    const nextAction =
      code in NEXT_ACTIONS
        ? NEXT_ACTIONS[code as Exclude<HoldCode, RemoteDeleteHold>]
        : (detail ?? 'Stop and inspect the worktree state before retrying.');
    steps.push(
      stepRecord(step, status === 'hold' ? 'held' : 'failed', {
        reason: code,
        nextAction,
        detail,
      }),
    );
    return finish(status, step, code, nextAction, orderedAt);
  };

  const verifyLineageAndLock = (
    expectedBranch?: string,
  ):
    | { ok: true; branch: string }
    | { ok: false; code: HoldCode; step: 'lineage-check' | 'lock-check' } => {
    const route = classifyReleasedClaimRoute(
      deps.releasedClaimCheck(),
      input.claimId,
      input.agentId,
      worktree,
      deps.realpath,
    );
    if (
      !route.ok ||
      (expectedBranch && route.lineage.branch !== expectedBranch)
    ) {
      return {
        ok: false,
        code: 'released-lineage-unverified',
        step: 'lineage-check',
      };
    }
    if (
      !classifyReleasedClaimLock(
        deps.claimLockCheck(worktree),
        input.claimId,
        input.agentId,
      )
    ) {
      return { ok: false, code: 'claim-lock-mismatch', step: 'lock-check' };
    }
    return { ok: true, branch: route.lineage.branch };
  };

  const inspect = (branchRef: string, branchTip: string): InspectResult =>
    inspectWorktree(
      deps,
      input.issueNumber,
      primary,
      worktree,
      branchRef,
      branchTip,
    );

  try {
    // Compare canonical keys, not the resolved strings: a differently cased or
    // aliased spelling of the primary path must still be refused here, before
    // any gate that could reach `git worktree remove`.
    if (
      canonicalPathKey(worktree, deps.realpath) ===
      canonicalPathKey(primary, deps.realpath)
    ) {
      return stop(
        'path-check',
        'inconsistent-worktree-state',
        'the primary worktree is never removed',
      );
    }
    const pathLinks = ancestorChain(worktree).find(
      (path) => deps.lstat(path) === 'symlink',
    );
    if (pathLinks !== undefined) {
      return stop(
        'path-check',
        'symlink-path',
        `a symlink at ${pathLinks} is on the worktree path`,
      );
    }
    steps.push(stepRecord('path-check', 'passed'));

    currentStep = 'attestation-check';
    if (input.apply && input.attestNoLiveSession !== true) {
      return stop('attestation-check', 'cleanup-attestation-required');
    }
    steps.push(
      stepRecord('attestation-check', 'passed', {
        detail: input.apply
          ? 'operator attested that no session is live for this worktree'
          : 'dry-run is read-only; apply requires --attest-no-live-session',
      }),
    );

    currentStep = 'lineage-check';
    const route = classifyReleasedClaimRoute(
      deps.releasedClaimCheck(),
      input.claimId,
      input.agentId,
      worktree,
      deps.realpath,
    );
    if (!route.ok) {
      return stop('lineage-check', 'released-lineage-unverified');
    }
    const branch = route.lineage.branch;
    steps.push(
      stepRecord('lineage-check', 'passed', {
        detail: `fresh released or stale claim lineage matches ${branch}`,
      }),
    );

    currentStep = 'lock-check';
    if (
      !classifyReleasedClaimLock(
        deps.claimLockCheck(worktree),
        input.claimId,
        input.agentId,
      )
    ) {
      return stop('lock-check', 'claim-lock-mismatch');
    }
    steps.push(
      stepRecord('lock-check', 'passed', {
        detail: `idd-claim.lock matches claim ${input.claimId} and agent ${input.agentId}`,
      }),
    );
    const branchRef = `refs/heads/${branch}`;
    if (deps.git(['check-ref-format', branchRef], primary).status !== 0) {
      return stop(
        'lineage-check',
        'released-lineage-unverified',
        'the claim branch is not a valid branch name',
      );
    }
    const branchTip = readBranchTip(deps, primary, branchRef);
    if (branchTip === null) {
      return stop(
        'worktree-check',
        'branch-tip-mismatch',
        'the claimed local branch is absent or unreadable',
      );
    }

    currentStep = 'worktree-check';
    const inspected = inspect(branchRef, branchTip);
    if (inspected.hold !== null) {
      return stop('worktree-check', inspected.hold.code, inspected.hold.detail);
    }
    if (!inspected.worktreePresent || !inspected.branchPresent) {
      return stop(
        'worktree-check',
        'inconsistent-worktree-state',
        'released cleanup requires the requested registered worktree and its local branch',
      );
    }
    steps.push(stepRecord('worktree-check', 'passed'));

    currentStep = 'preserve';
    if (!input.apply) {
      steps.push(
        stepRecord(
          'preserve',
          inspected.preserveNodeModules === null ? 'skipped' : 'would-run',
          inspected.preserveNodeModules === null
            ? { detail: 'no node_modules/ directory needs preservation' }
            : {
                detail: `node_modules/ would move to ${inspected.preserveNodeModules.destination}`,
              },
        ),
      );
      steps.push(
        stepRecord('remove', 'would-run', {
          detail: 'the worktree would be removed',
        }),
      );
      steps.push(
        stepRecord('branch-remove', 'would-run', {
          detail: 'the local branch would be removed with git branch -d',
        }),
      );
      return finish('dry-run', null, null, null);
    }

    const applySteps = (): F4WorktreeBranchReport => {
      currentStep = 'lineage-check';
      const lockedLineage = verifyLineageAndLock(branch);
      if (!lockedLineage.ok) {
        return stop(
          lockedLineage.step,
          lockedLineage.code,
          'lineage or lock changed while waiting for the clone lock',
        );
      }
      if (readBranchTip(deps, primary, branchRef) !== branchTip) {
        return stop(
          'worktree-check',
          'branch-tip-mismatch',
          'the local branch tip changed while waiting for the clone lock',
        );
      }
      const lockedInspection = inspect(branchRef, branchTip);
      if (lockedInspection.hold !== null) {
        return stop(
          'worktree-check',
          lockedInspection.hold.code,
          lockedInspection.hold.detail,
        );
      }
      if (
        !lockedInspection.worktreePresent ||
        !lockedInspection.branchPresent
      ) {
        return stop(
          'worktree-check',
          'inconsistent-worktree-state',
          'the registered worktree or local branch disappeared while waiting for the clone lock',
        );
      }

      let preservedDestination: string | null = null;
      if (lockedInspection.preserveNodeModules !== null) {
        currentStep = 'preserve';
        const beforeMove = verifyLineageAndLock(branch);
        if (!beforeMove.ok) {
          return stop(
            beforeMove.step,
            beforeMove.code,
            'lineage or lock changed before preservation',
          );
        }
        const moved = moveNodeModules(
          deps,
          primary,
          worktree,
          lockedInspection.preserveNodeModules.destination,
          lockedInspection.preserveNodeModules.sourceIdentity,
          lockedInspection.preserveNodeModules.parents,
        );
        if (moved.hold !== null || moved.result === null) {
          return stop('preserve', 'dirty-worktree', moved.hold);
        }
        preservedDestination = moved.result.destination;
        steps.push(
          stepRecord('preserve', 'done', {
            detail: `node_modules/ was preserved at ${preservedDestination}`,
          }),
        );
      } else {
        steps.push(
          stepRecord('preserve', 'skipped', {
            detail: 'no node_modules/ directory needs preservation',
          }),
        );
      }

      currentStep = 'lineage-check';
      const beforeRemoval = verifyLineageAndLock(branch);
      if (!beforeRemoval.ok) {
        return stop(
          beforeRemoval.step,
          beforeRemoval.code,
          preservedDestination === null
            ? 'lineage or lock changed before final status and removal'
            : `lineage or lock changed after preserving node_modules/ at ${preservedDestination}`,
          'hold',
          'preserve',
        );
      }
      currentStep = 'worktree-check';
      const finalInspection = inspect(branchRef, branchTip);
      if (finalInspection.hold !== null) {
        return stop(
          'worktree-check',
          finalInspection.hold.code,
          preservedDestination === null
            ? finalInspection.hold.detail
            : `${finalInspection.hold.detail ?? 'final worktree checks failed'}; node_modules/ remains preserved at ${preservedDestination}`,
          'hold',
          'preserve',
        );
      }
      if (!finalInspection.worktreePresent || !finalInspection.branchPresent) {
        return stop(
          'worktree-check',
          'inconsistent-worktree-state',
          `the registered worktree or branch changed before removal${preservedDestination === null ? '' : `; node_modules/ remains preserved at ${preservedDestination}`}`,
          'hold',
          'preserve',
        );
      }

      currentStep = 'remove';
      const removed = deps.git(['worktree', 'remove', worktree], primary);
      if (removed.status !== 0) {
        return stop(
          'remove',
          'worktree-remove-refused',
          `${worktreeRemoveRefusalDetail(deps, worktree, primary, removed.stderr)}${preservedDestination === null ? '' : `; node_modules/ remains preserved at ${preservedDestination}`}`,
          'failed',
        );
      }
      steps.push(
        stepRecord('remove', 'done', {
          detail:
            preservedDestination === null
              ? null
              : `node_modules/ remains preserved at ${preservedDestination}`,
        }),
      );

      currentStep = 'branch-remove';
      const deleted = deps.git(['branch', '-d', '--', branch], primary);
      if (deleted.status !== 0) {
        const remainingTip = readBranchTip(deps, primary, branchRef);
        if (remainingTip !== null) {
          return stop(
            'branch-remove',
            'released-branch-remains',
            `the worktree was removed, but local branch ${branch} remains at ${remainingTip}; git branch -d refused: ${deleted.stderr.trim()}${preservedDestination === null ? '' : `; node_modules/ remains preserved at ${preservedDestination}`}`,
          );
        }
        const ref = deps.git(
          ['show-ref', '--verify', '--quiet', branchRef],
          primary,
        );
        if (ref.status !== 1) {
          return stop(
            'branch-remove',
            'inconsistent-worktree-state',
            `the worktree was removed, but the local branch state is unreadable${preservedDestination === null ? '' : `; node_modules/ remains preserved at ${preservedDestination}`}`,
          );
        }
        steps.push(
          stepRecord('branch-remove', 'done', {
            detail: 'the local branch was already absent',
          }),
        );
      } else {
        steps.push(stepRecord('branch-remove', 'done'));
      }
      return finish('complete', null, null, null);
    };

    const locked = deps.withCloneLock(applySteps);
    if (!locked.acquired) {
      return stop(
        'worktree-check',
        'lock-busy',
        'the clone-scoped lock is held by another session',
      );
    }
    return locked.value;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    return stop(currentStep, 'inconsistent-worktree-state', detail, 'failed');
  }
}

/**
 * Run F4 steps 4 to 6 in order, stopping at the first hold or failure. In a
 * dry run (`apply` false) the proof check, the step 5 inspection, and the
 * step 6 dry run run, and nothing mutates: step 4 and the removals report
 * `would-run`.
 */
function runPlan(
  input: F4WorktreeBranchInput,
  deps: F4WorktreeBranchDeps,
  steps: F4StepRecord[],
): F4WorktreeBranchReport {
  const mode = input.apply ? 'apply' : 'dry-run';
  const primary = input.primaryRoot;
  const worktree = resolve(input.worktree);

  const finish = (
    status: F4ReportStatus,
    failedAt: { index: number; step: StepName } | null,
    stop: { reason: string; nextAction: string } | null,
  ): F4WorktreeBranchReport => {
    const failedIndex = failedAt?.index ?? -1;
    return {
      protocolVersion: '1',
      issueNumber: input.issueNumber,
      cleanupMode: input.cleanupMode ?? 'merged-pr',
      mode,
      status,
      steps,
      reason: stop?.reason ?? null,
      nextAction: stop?.nextAction ?? null,
      failedStep: status === 'failed' ? (failedAt?.step ?? null) : null,
      notRunSteps:
        status === 'complete' || status === 'dry-run'
          ? []
          : PLAN_ORDER.slice(failedIndex + 1),
    };
  };

  const holdAt = (
    index: number,
    step: StepName,
    phase: string | null,
    hold: Hold,
  ): F4WorktreeBranchReport => {
    const action = nextActionFor(hold);
    steps.push(
      stepRecord(step, 'held', {
        phase,
        reason: hold.code,
        nextAction: action,
        detail: hold.detail,
      }),
    );
    return finish(
      'hold',
      { index, step },
      {
        reason: hold.code,
        nextAction: action,
      },
    );
  };

  const failAt = (
    index: number,
    step: StepName,
    phase: string | null,
    error: FlowError,
  ): F4WorktreeBranchReport => {
    const code = error.code ?? null;
    const nextAction =
      code !== null
        ? NEXT_ACTIONS[code]
        : 'Failed. Inspect the state named in the detail. Nothing else ran, and a rerun reads the proof again and posts nothing.';
    steps.push(
      stepRecord(step, 'failed', {
        phase,
        reason: code ?? 'failed',
        nextAction,
        detail: error.detail,
      }),
    );
    return finish(
      'failed',
      { index, step },
      {
        reason: code ?? 'failed',
        nextAction: code !== null ? nextAction : error.detail,
      },
    );
  };

  // 0. No-follow check of the worktree path and each ancestor. Nothing else
  // touches the path before this passes.
  if (worktree === resolve(primary)) {
    return holdAt(0, 'path-check', null, {
      code: 'inconsistent-worktree-state',
      detail:
        'the worktree path is the primary worktree; the primary is never removed',
    });
  }
  const pathLinks = ancestorChain(worktree).find(
    (path) => deps.lstat(path) === 'symlink',
  );
  if (pathLinks !== undefined) {
    return holdAt(0, 'path-check', null, {
      code: 'symlink-path',
      detail: `a symlink at ${pathLinks} is on the worktree path`,
    });
  }
  steps.push(stepRecord('path-check', 'passed'));

  // 1. Claim check before step 4.
  const claimPre = classifyClaimAssert(
    deps.assertClaim(worktree),
    input.claimId,
    input.agentId,
  );
  if (!claimPre.ok) {
    return holdAt(1, 'claim-check', 'before-step-4', {
      code: claimPre.code,
      detail: null,
    });
  }
  steps.push(stepRecord('claim-check', 'passed', { phase: 'before-step-4' }));
  const branch = claimPre.branch;
  const branchRef = `refs/heads/${branch}`;
  if (deps.git(['check-ref-format', branchRef], primary).status !== 0) {
    return holdAt(1, 'claim-check', 'before-step-4', {
      code: 'inconsistent-worktree-state',
      detail: `the claim branch ${branch} is not a valid branch name`,
    });
  }

  // 2. The proof dry run. The helper never passes `--apply` to it.
  const proofCheck = classifyProofEnvelope(deps.proofDryRun(), input.claimId);
  if (!proofCheck.ok) {
    return holdAt(2, 'proof-check', null, {
      code: proofCheck.code,
      detail: proofCheck.detail ?? null,
    });
  }
  const proof = proofCheck.values;
  if (proof.branch !== branch) {
    return holdAt(2, 'proof-check', null, {
      code: 'conflicting-marker',
      detail: `the proof names branch ${proof.branch}, but the claim names ${branch}`,
    });
  }
  steps.push(stepRecord('proof-check', 'passed', { reason: 'reusable' }));

  // 3. Steps 4 and 5 run under the clone-scoped lock in apply mode. A dry
  // run reads the same state without taking the lock.
  const runSteps45 = (): {
    hold: Hold | null;
    error: FlowError | null;
    at: StepName;
  } => {
    return runStep4And5(
      input,
      deps,
      primary,
      worktree,
      branch,
      branchRef,
      proof,
      steps,
      input.apply,
    );
  };
  let outcome: { hold: Hold | null; error: FlowError | null; at: StepName };
  if (input.apply) {
    const locked = deps.withCloneLock(runSteps45);
    if (!locked.acquired) {
      return holdAt(3, 'step-4', null, {
        code: 'lock-busy',
        detail: 'the clone-scoped lock is held by another session',
      });
    }
    outcome = locked.value;
  } else {
    outcome = runSteps45();
  }
  if (outcome.error !== null) {
    return failAt(
      outcome.at === 'step-4' ? 3 : 4,
      outcome.at,
      null,
      outcome.error,
    );
  }
  if (outcome.hold !== null) {
    return holdAt(
      outcome.at === 'step-4' ? 3 : 4,
      outcome.at,
      null,
      outcome.hold,
    );
  }

  // 4. Claim check before step 6. Apply has already removed the worktree,
  // so an expected post-removal occupancy result is kept. A dry run has
  // not removed it, and still requires a normal assert.
  const claimPost = input.apply
    ? classifyPostRemovalClaimAssert(
        deps.assertClaim(worktree),
        input.claimId,
        input.agentId,
        worktree,
      )
    : classifyClaimAssert(
        deps.assertClaim(worktree),
        input.claimId,
        input.agentId,
      );
  if (!claimPost.ok) {
    return holdAt(5, 'claim-check', 'before-step-6', {
      code: claimPost.code,
      detail: null,
    });
  }
  steps.push(stepRecord('claim-check', 'passed', { phase: 'before-step-6' }));

  // 5. Step 6: the remote branch.
  return runStep6(input, deps, proof, branch, steps, finish, holdAt, failAt);
}

/** LocalSystem. Its denied records are listed as not inspected, not refused. */
const LOCAL_SYSTEM_SID = 'S-1-5-18';

/** The most characters of a reader's error reason that the detail keeps. */
const READER_REASON_LIMIT = 120;

/** What the holder check found: the stop it reaches, and the records it did not inspect. */
interface HolderCheck {
  readonly hold: Hold | null;
  /** Denied records listed without being inspected, as `pid` text. */
  readonly notInspected: readonly string[];
}

/**
 * The realpath of `path` for the holder check, or null when it cannot be
 * placed: realpath throws or returns nothing, or it returns a path that is not
 * drive- or UNC-qualified. `isWithinWin32Root` reads such a path as outside
 * every root, so it is rejected here rather than taken as a non-holder.
 */
function holderRealpath(
  deps: F4WorktreeBranchDeps,
  path: string,
): string | null {
  try {
    const resolved = deps.realpath(path);
    return typeof resolved === 'string' && isWithinWin32Root(resolved, resolved)
      ? resolved
      : null;
  } catch {
    return null;
  }
}

/**
 * Sort the records of one reader result into holders, unknowns, and denied
 * records not inspected. A throw in the scan becomes an unknown, so a
 * malformed result never reads as a clean one.
 */
function scanHolderRecords(
  deps: F4WorktreeBranchDeps,
  worktreeReal: string,
  read: WindowsProcessRecords,
  holders: string[],
  unknown: string[],
  notInspected: string[],
): void {
  try {
    const { currentSid, records } = read;
    if (!Array.isArray(records) || records.length === 0) {
      // A complete read always includes the reader's own process, so an empty
      // list means the enumeration failed, and it cannot show that nothing holds
      // the worktree.
      unknown.push('the process reader returned no process records');
    }
    if (typeof currentSid !== 'string' || currentSid === '') {
      unknown.push('the process reader printed no current user SID');
    }
    for (const record of records) {
      const { pid, kind, ownerSid, directory, reason, bitness } = record;
      switch (kind) {
        case 'exited':
          break;
        case 'denied':
          // Owned by the current user, by LocalSystem, or by an owner that
          // cannot be read: listed, not inspected. Another account is skipped.
          if (
            typeof ownerSid !== 'string' ||
            ownerSid === currentSid ||
            ownerSid === LOCAL_SYSTEM_SID
          ) {
            notInspected.push(
              `pid ${pid} (owner ${typeof ownerSid === 'string' ? ownerSid : 'unreadable'})`,
            );
          }
          break;
        case 'live': {
          // A live record is a holder whatever its owner, so its directory must
          // be placed. The reader does not read the directory of a 32-bit
          // process: such a process is listed as not inspected and does not stop
          // the check (operator decision on issue #5363, 2026-11-24, because
          // persistent 32-bit services would otherwise block every win32 cleanup).
          // A 64-bit live record without a directory stays unknown.
          if (typeof directory !== 'string') {
            if (bitness === 32) {
              notInspected.push(
                `pid ${pid} (live 32-bit process; directory not read)`,
              );
            } else {
              unknown.push(
                `pid ${pid} is live with no directory, so its location cannot be checked`,
              );
            }
            break;
          }
          const real = holderRealpath(deps, directory);
          if (real === null) {
            unknown.push(
              `the directory of pid ${pid} cannot be resolved with realpath`,
            );
          } else if (isWithinWin32Root(worktreeReal, real)) {
            holders.push(`pid ${pid} at ${directory}`);
          }
          break;
        }
        case 'error': {
          const text =
            typeof reason === 'string' && reason !== ''
              ? `: ${reason.slice(0, READER_REASON_LIMIT)}`
              : '';
          unknown.push(`pid ${pid} could not be read${text}`);
          break;
        }
        default:
          unknown.push(`pid ${pid} has an unrecognized record kind`);
      }
    }
  } catch {
    unknown.push('the process reader returned an unreadable result');
  }
}

/**
 * The win32 holder check (kurone-kito/idd-skill#5363), run before the first
 * mutation of step 4. A process whose directory lies inside the worktree would
 * make `git worktree remove` fail after the primary had been fast-forwarded, so
 * the run stops first. It only reads, in both modes, and it makes no reader
 * call off win32.
 *
 * A live record inside the worktree is a holder, whatever its owner. A denied
 * record owned by the current user, by LocalSystem, or by an unreadable owner
 * is listed as not inspected and does not stop the run; a denied record of any
 * other owner is skipped. An exited record is skipped. Anything the check
 * cannot place is unknown and stops the run: a reader that throws, an error
 * record, a live record with no directory, a path that realpath cannot resolve,
 * and a record of an unrecognized kind. A holder wins over an unknown, and the
 * detail reports both.
 */
function checkWorktreeHolders(
  deps: F4WorktreeBranchDeps,
  worktree: string,
): HolderCheck {
  if (deps.platform !== 'win32') {
    return { hold: null, notInspected: [] };
  }
  const holders: string[] = [];
  const unknown: string[] = [];
  const notInspected: string[] = [];
  const worktreeReal = holderRealpath(deps, worktree);
  if (worktreeReal === null) {
    // No reader call: the worktree cannot be placed, so no record could be.
    unknown.push('the worktree path cannot be resolved with realpath');
  } else {
    let read: WindowsProcessRecords | null = null;
    try {
      read = deps.readWindowsProcesses() ?? null;
      if (read === null) {
        unknown.push('the process reader returned no result');
      }
    } catch {
      unknown.push('the process reader failed');
    }
    if (read !== null) {
      scanHolderRecords(
        deps,
        worktreeReal,
        read,
        holders,
        unknown,
        notInspected,
      );
    }
  }
  const parts: string[] = [];
  if (holders.length > 0) {
    parts.push(
      `process(es) with a directory inside the worktree: ${holders.join('; ')}`,
    );
  }
  if (unknown.length > 0) {
    parts.push(`the holder check cannot finish: ${unknown.join('; ')}`);
  }
  if (parts.length === 0) {
    return { hold: null, notInspected };
  }
  // A stop keeps the list of processes not inspected, so the operator sees
  // every process the check could not place (for example a 32-bit service).
  const note = notInspectedDetail(notInspected);
  if (note !== null) {
    parts.push(note);
  }
  return {
    hold: {
      code: holders.length > 0 ? 'worktree-holder' : 'worktree-unknown',
      detail: parts.join('. '),
    },
    notInspected,
  };
}

/** The step detail that lists the processes not inspected, or null. */
function notInspectedDetail(notInspected: readonly string[]): string | null {
  return notInspected.length === 0
    ? null
    : `the holder check did not inspect ${notInspected.length} process(es): ${notInspected.join('; ')}`;
}

/**
 * Steps 4 and 5. In a dry run, step 4 reports `would-run` and step 5 runs the
 * read-only inspection; in apply mode both mutate. Returns the hold or error
 * that stopped the run, or no hold when both steps finish.
 */
function runStep4And5(
  input: F4WorktreeBranchInput,
  deps: F4WorktreeBranchDeps,
  primary: string,
  worktree: string,
  branch: string,
  branchRef: string,
  proof: ProofValues,
  steps: F4StepRecord[],
  apply: boolean,
): { hold: Hold | null; error: FlowError | null; at: StepName } {
  // Step 4, primary fast-forward. The holder check (#5363) runs after the
  // proof checks and before the first mutation, which is the fast-forward. A
  // dry run runs it at the same point, so both modes stop the same way.
  if (!apply) {
    const holders = checkWorktreeHolders(deps, worktree);
    if (holders.hold !== null) {
      return { hold: holders.hold, error: null, at: 'step-4' };
    }
    const target = readDevelopmentTarget(deps, primary, proof.pr);
    if (target.base === null) {
      return { hold: target.hold, error: null, at: 'step-4' };
    }
    const note = notInspectedDetail(holders.notInspected);
    steps.push(
      stepRecord('step-4', 'would-run', {
        detail: `fetch, then fast-forward ${target.base} from origin${note === null ? '' : `; ${note}`}`,
      }),
    );
  } else {
    // The claim may have changed while the lock was waited for, so it is
    // checked again under the lock, before the first mutation.
    const claimLocked = classifyClaimAssert(
      deps.assertClaim(worktree),
      input.claimId,
      input.agentId,
    );
    if (!claimLocked.ok) {
      return {
        hold: {
          code: claimLocked.code,
          detail: 'lost while waiting for the clone lock',
        },
        error: null,
        at: 'step-4',
      };
    }
    const holders = checkWorktreeHolders(deps, worktree);
    if (holders.hold !== null) {
      return { hold: holders.hold, error: null, at: 'step-4' };
    }
    const step4 = runPrimaryFastForward(deps, primary, proof.pr);
    if (step4.hold !== null || step4.error !== null) {
      return { ...step4, at: 'step-4' };
    }
    steps.push(
      stepRecord('step-4', 'done', {
        detail: notInspectedDetail(holders.notInspected),
      }),
    );
  }

  // Step 5, inspection then removal.
  const inspected = inspectWorktree(
    deps,
    input.issueNumber,
    primary,
    worktree,
    branchRef,
    proof.branchTip,
  );
  if (inspected.hold !== null) {
    return { hold: inspected.hold, error: null, at: 'step-5' };
  }
  if (!apply) {
    // Read-only: names the modules/ move that a refused removal would need
    // (#5434). Nothing is written in a dry run.
    const modulesPlan = inspected.worktreePresent
      ? planModulesMove(deps, input.issueNumber, primary, worktree)
      : null;
    // A modules/ directory that cannot be moved makes the apply run refuse the
    // removal, so the dry run is not runnable either (#5434).
    // An unreadable git directory leaves open whether a modules/ directory
    // exists, so the dry run does not report the step as runnable either (#5434).
    if (
      modulesPlan !== null &&
      (modulesPlan.kind === 'hold' || modulesPlan.kind === 'unreadable')
    ) {
      const detail = `${modulesPlan.detail}; the apply run would refuse the removal if git refuses it`;
      steps.push(
        stepRecord('step-5', 'held', {
          reason: 'worktree-remove-refused',
          detail,
        }),
      );
      return {
        hold: { code: 'worktree-remove-refused', detail },
        error: null,
        at: 'step-5',
      };
    }
    const modulesNote =
      modulesPlan === null || modulesPlan.kind === 'none'
        ? ''
        : `; if the removal is refused with the submodule fatal, the worktree modules/ directory would move to ${modulesPlan.destination}`;
    steps.push(
      stepRecord('step-5', 'would-run', {
        detail: inspected.worktreePresent
          ? inspected.preserveNodeModules === null
            ? `the worktree and branch would be removed${modulesNote}`
            : `node_modules/ would move to ${inspected.preserveNodeModules.destination}; the worktree and branch would be removed${modulesNote}`
          : 'the worktree is already absent; only the branch would be removed',
      }),
    );
    return { hold: null, error: null, at: 'step-5' };
  }

  // Apply: pre-removal claim check, optional preservation, then removal.
  const claimRemoval = classifyClaimAssert(
    deps.assertClaim(worktree),
    input.claimId,
    input.agentId,
  );
  if (!claimRemoval.ok) {
    return {
      hold: { code: claimRemoval.code, detail: 'before removal' },
      error: null,
      at: 'step-5',
    };
  }
  let preservedDestination: string | null = null;
  // Where the worktree-private modules/ directory went, if the step 5 removal
  // needed the move after a refusal (#5434).
  let modulesPreservedAt: string | null = null;
  if (inspected.preserveNodeModules !== null) {
    const moved = moveNodeModules(
      deps,
      primary,
      worktree,
      inspected.preserveNodeModules.destination,
      inspected.preserveNodeModules.sourceIdentity,
      inspected.preserveNodeModules.parents,
    );
    if (moved.hold !== null || moved.result === null) {
      return {
        hold: { code: 'dirty-worktree', detail: moved.hold },
        error: null,
        at: 'step-5',
      };
    }
    preservedDestination = moved.result.destination;

    const postMoveStatus = deps.git(
      [
        '-C',
        worktree,
        'status',
        '--porcelain',
        '--ignored',
        '--untracked-files=normal',
      ],
      primary,
    );
    if (postMoveStatus.status !== 0) {
      return {
        hold: {
          code: 'inconsistent-worktree-state',
          detail: `node_modules/ was preserved at ${preservedDestination}, but git status failed: ${postMoveStatus.stderr.trim()}`,
        },
        error: null,
        at: 'step-5',
      };
    }
    if (postMoveStatus.stdout.length > 0) {
      return {
        hold: {
          code: 'dirty-worktree',
          detail: `node_modules/ was preserved at ${preservedDestination}, but the worktree still has status output`,
        },
        error: null,
        at: 'step-5',
      };
    }
  }
  if (inspected.worktreePresent) {
    // The final network-backed ownership assertion runs before this scan.
    // Check for content created during that assertion. This scan and git's
    // removal are not atomic; callers must stop concurrent worktree writers.
    const claimBeforeFinalStatus = classifyClaimAssert(
      deps.assertClaim(worktree),
      input.claimId,
      input.agentId,
    );
    if (!claimBeforeFinalStatus.ok) {
      return {
        hold: {
          code: claimBeforeFinalStatus.code,
          detail:
            preservedDestination === null
              ? 'before the final worktree status check and removal'
              : `after preserving node_modules/ at ${preservedDestination}`,
        },
        error: null,
        at: 'step-5',
      };
    }
    const finalStatus = deps.git(
      [
        '-C',
        worktree,
        'status',
        '--porcelain',
        '--ignored',
        '--untracked-files=normal',
      ],
      primary,
    );
    if (finalStatus.status !== 0) {
      return {
        hold: {
          code: 'inconsistent-worktree-state',
          detail: `the final worktree status check failed after the claim assertion${preservedDestination === null ? '' : `; node_modules/ was preserved at ${preservedDestination}`}: ${finalStatus.stderr.trim()}`,
        },
        error: null,
        at: 'step-5',
      };
    }
    if (finalStatus.stdout.length > 0) {
      return {
        hold: {
          code: 'dirty-worktree',
          detail: `the worktree still has status output after the final claim assertion; the helper did not move newly appearing content${preservedDestination === null ? '' : `; node_modules/ was preserved at ${preservedDestination}`}`,
        },
        error: null,
        at: 'step-5',
      };
    }
    const removed = deps.git(['worktree', 'remove', worktree], primary);
    if (removed.status !== 0) {
      const nodeModulesNote =
        preservedDestination === null
          ? ''
          : `; node_modules/ was preserved at ${preservedDestination}`;
      if (!removed.stderr.includes(SUBMODULE_REMOVAL_FATAL)) {
        return {
          hold: null,
          error: {
            kind: 'failed',
            code: 'worktree-remove-refused',
            detail: `${worktreeRemoveRefusalDetail(deps, worktree, primary, removed.stderr)}${nodeModulesNote}`,
          },
          at: 'step-5',
        };
      }
      // A populated submodule's modules/ directory is the only thing left to
      // move (#5434). The F4 path moves it here and removes the worktree once
      // more without --force. The preserved root is named in every refusal.
      const preservedRoot = join(deps.stateRoot, 'idd-skill', 'f4-preserved');
      const outcome = moveModulesAndRemove(
        deps,
        input.issueNumber,
        primary,
        worktree,
        removed.stderr,
      );
      if (outcome.kind === 'held') {
        return {
          hold: {
            code: 'modules-move-held',
            detail: `${outcome.detail}; preserved moves go under ${preservedRoot}${nodeModulesNote}`,
          },
          error: null,
          at: 'step-5',
        };
      }
      if (outcome.kind === 'refused') {
        return {
          hold: null,
          error: {
            kind: 'failed',
            code: 'worktree-remove-refused',
            detail: `git worktree remove refused: ${removed.stderr.trim()}; ${outcome.detail}; preserved moves go under ${preservedRoot}${nodeModulesNote}`,
          },
          at: 'step-5',
        };
      }
      modulesPreservedAt = outcome.destination;
    }
  }
  if (inspected.branchPresent) {
    const deleted = deps.git(['branch', '-d', '--', branch], primary);
    if (deleted.status !== 0) {
      const tip = readBranchTip(deps, primary, branchRef);
      if (tip !== proof.head) {
        return {
          hold: {
            code: 'local-branch-unmerged-commits',
            detail: `git branch -d refused, and the tip ${tip ?? 'unknown'} is not the proof head ${proof.head}${preservedDestination === null ? '' : `; node_modules/ was preserved at ${preservedDestination}`}${modulesPreservedAt === null ? '' : `; the worktree modules/ directory was preserved at ${modulesPreservedAt}`}`,
          },
          error: null,
          at: 'step-5',
        };
      }
      steps.push(
        stepRecord('step-5', 'done', {
          detail: `git branch -d kept the branch, whose tip equals the proof head. Comment on the issue before any git branch -D, as merge doc F4 step 5 asks${preservedDestination === null ? '' : `; node_modules/ was preserved at ${preservedDestination}`}${modulesPreservedAt === null ? '' : `; the worktree modules/ directory was preserved at ${modulesPreservedAt}`}`,
        }),
      );
      return { hold: null, error: null, at: 'step-5' };
    }
  }
  const preservedSummary = [
    preservedDestination === null
      ? null
      : `node_modules/ was preserved at ${preservedDestination}`,
    modulesPreservedAt === null
      ? null
      : `the worktree modules/ directory was preserved at ${modulesPreservedAt}`,
  ]
    .filter((part): part is string => part !== null)
    .join('; ');
  steps.push(
    stepRecord('step-5', 'done', {
      detail: preservedSummary === '' ? null : preservedSummary,
    }),
  );
  return { hold: null, error: null, at: 'step-5' };
}

function readBranchTip(
  deps: F4WorktreeBranchDeps,
  primary: string,
  branchRef: string,
): string | null {
  const result = deps.git(
    ['rev-parse', '--verify', '--quiet', branchRef],
    primary,
  );
  if (result.status !== 0) {
    return null;
  }
  const tip = result.stdout.trim();
  return FULL_SHA.test(tip) ? tip : null;
}

/**
 * The development branch, from the pull request base ref, and the holder
 * check. Both are read-only. A branch another worktree has checked out holds,
 * so the switch never reaches it.
 */
function readDevelopmentTarget(
  deps: F4WorktreeBranchDeps,
  primary: string,
  pr: number,
): { base: string; hold: null } | { base: null; hold: Hold } {
  const base = deps.prBaseRef(pr);
  if (
    base === null ||
    base.startsWith('-') ||
    deps.git(['check-ref-format', `refs/heads/${base}`], primary).status !== 0
  ) {
    return { base: null, hold: { code: 'base-ref-unreadable', detail: null } };
  }
  const listing = deps.git(['worktree', 'list', '--porcelain', '-z'], primary);
  let records: LocalWorktreeRecord[];
  try {
    if (listing.status !== 0) {
      throw new Error('git worktree list failed');
    }
    records = parseLocalWorktreeList(listing.stdout);
  } catch {
    return {
      base: null,
      hold: {
        code: 'inconsistent-worktree-state',
        detail: 'git worktree list could not be read',
      },
    };
  }
  const primaryReal = deps.realpath(primary) ?? resolve(primary);
  const holder = records.find(
    (record) =>
      record.branchRef === `refs/heads/${base}` &&
      (deps.realpath(record.path) ?? resolve(record.path)) !== primaryReal,
  );
  if (holder !== undefined) {
    return {
      base: null,
      hold: {
        code: 'development-branch-in-use',
        detail: `${base} is checked out at ${holder.path}`,
      },
    };
  }
  return { base, hold: null };
}

/** Step 4: fetch, switch to the development branch, fast-forward. */
function runPrimaryFastForward(
  deps: F4WorktreeBranchDeps,
  primary: string,
  pr: number,
): { hold: Hold | null; error: FlowError | null } {
  const fetched = deps.git(['fetch', 'origin'], primary);
  if (fetched.status !== 0) {
    return {
      hold: { code: 'fetch-failed', detail: fetched.stderr.trim() || null },
      error: null,
    };
  }
  const target = readDevelopmentTarget(deps, primary, pr);
  if (target.base === null) {
    return { hold: target.hold, error: null };
  }
  const base = target.base;
  const probe = deps.git(
    ['show-ref', '--verify', '--quiet', `refs/heads/${base}`],
    primary,
  );
  // show-ref exits 1 for an absent ref. Any other failure is unreadable, and it
  // must not read as absent, or the switch would create the branch.
  if (probe.status !== 0 && probe.status !== 1) {
    return {
      hold: {
        code: 'primary-update-failed',
        detail: `the development branch ref could not be read: ${probe.stderr.trim()}`,
      },
      error: null,
    };
  }
  const hasLocal = probe.status === 0;
  const switched = deps.git(
    hasLocal
      ? ['switch', '--no-overwrite-ignore', base]
      : [
          'switch',
          '--no-overwrite-ignore',
          '-c',
          base,
          '--track',
          `origin/${base}`,
        ],
    primary,
  );
  if (switched.status !== 0) {
    return refusalHold(deps, primary, switched);
  }
  const merged = deps.git(
    [
      '-c',
      'merge.autoStash=false',
      'merge',
      '--ff-only',
      '--no-overwrite-ignore',
      `origin/${base}`,
    ],
    primary,
  );
  if (merged.status !== 0) {
    return refusalHold(deps, primary, merged);
  }
  return { hold: null, error: null };
}

/** Map a refused switch or merge to its hold code, fail closed. */
function refusalHold(
  deps: F4WorktreeBranchDeps,
  primary: string,
  result: GitResult,
): { hold: Hold | null; error: FlowError | null } {
  const text = `${result.stdout}\n${result.stderr}`;
  if (text.includes('already used by worktree')) {
    return {
      hold: { code: 'development-branch-in-use', detail: text.trim() },
      error: null,
    };
  }
  const refusal = classifyPrimaryRefusal(text);
  if (refusal !== null) {
    return { hold: { code: refusal.code, detail: text.trim() }, error: null };
  }
  if (
    text.includes('would be overwritten by merge') ||
    text.includes('would be overwritten by checkout')
  ) {
    const paths = parseOverwrittenPaths(text);
    const allIgnored =
      paths.length > 0 &&
      paths.every((path) => {
        const check = deps.git(['check-ignore', '-q', '--', path], primary);
        return check.status === 0;
      });
    return {
      hold: {
        code: allIgnored
          ? 'primary-ignored-overwrite'
          : 'primary-worktree-dirty',
        detail: text.trim(),
      },
      error: null,
    };
  }
  return {
    hold: { code: 'primary-update-failed', detail: text.trim() },
    error: null,
  };
}

interface InspectResult {
  readonly hold: Hold | null;
  readonly worktreePresent: boolean;
  readonly branchPresent: boolean;
  readonly preserveNodeModules: {
    readonly destination: string;
    readonly sourceIdentity: string;
    readonly parents: readonly PreservationParent[];
  } | null;
}

interface PreserveNodeModulesResult {
  readonly destination: string;
}

/**
 * Step 5's read-only checks, in order: the registration, the branch tip, the
 * worktree status, the populated submodules, and each tracked path. A hold
 * here removes nothing.
 */
function inspectWorktree(
  deps: F4WorktreeBranchDeps,
  issueNumber: number,
  primary: string,
  worktree: string,
  branchRef: string,
  expectedBranchTip: string,
): InspectResult {
  const none = (code: HoldCode, detail: string | null): InspectResult => ({
    hold: { code, detail },
    worktreePresent: false,
    branchPresent: false,
    preserveNodeModules: null,
  });

  const listing = deps.git(['worktree', 'list', '--porcelain', '-z'], primary);
  let records: LocalWorktreeRecord[];
  try {
    if (listing.status !== 0) {
      throw new Error('git worktree list failed');
    }
    records = parseLocalWorktreeList(listing.stdout);
  } catch {
    return none(
      'inconsistent-worktree-state',
      'git worktree list could not be read',
    );
  }
  const target = deps.realpath(worktree) ?? resolve(worktree);
  const record = records.find(
    (entry) => (deps.realpath(entry.path) ?? resolve(entry.path)) === target,
  );
  const present = deps.lstat(worktree) !== 'absent';

  if (!present && record === undefined) {
    // Both absent: skip the removal and check only the branch.
    const tip = readBranchTip(deps, primary, branchRef);
    const ref = deps.git(
      ['show-ref', '--verify', '--quiet', branchRef],
      primary,
    );
    if (ref.status !== 0 && ref.status !== 1) {
      return none(
        'inconsistent-worktree-state',
        `the branch ref could not be read: ${ref.stderr.trim()}`,
      );
    }
    const exists = ref.status === 0;
    if (exists && tip !== expectedBranchTip) {
      return none(
        'branch-tip-mismatch',
        `local tip ${tip ?? 'unknown'} differs from the expected tip ${expectedBranchTip}`,
      );
    }
    return {
      hold: null,
      worktreePresent: false,
      branchPresent: exists,
      preserveNodeModules: null,
    };
  }
  if (!present || record === undefined || record.prunable) {
    return none(
      'inconsistent-worktree-state',
      present
        ? 'the path exists but git does not register it'
        : 'git registers the path, but it is missing',
    );
  }
  if (record.branchRef !== branchRef) {
    return none(
      'inconsistent-worktree-state',
      `the worktree is on ${record.branchRef ?? 'a detached HEAD'}, not ${branchRef}`,
    );
  }
  if (record.locked) {
    return none(
      'inconsistent-worktree-state',
      'the worktree is locked; inspect the preservation recovery state and unlock it manually before rerunning cleanup',
    );
  }
  const tip = readBranchTip(deps, primary, branchRef);
  if (tip === null) {
    return none(
      'branch-tip-mismatch',
      `${branchRef} is missing while its worktree exists`,
    );
  }
  if (tip !== expectedBranchTip) {
    return none(
      'branch-tip-mismatch',
      `local tip ${tip} differs from the expected tip ${expectedBranchTip}`,
    );
  }

  const status = deps.git(
    [
      '-C',
      worktree,
      'status',
      '--porcelain',
      '--ignored',
      '--untracked-files=normal',
    ],
    primary,
  );
  if (status.status !== 0) {
    return none(
      'inconsistent-worktree-state',
      `git status failed: ${status.stderr.trim()}`,
    );
  }
  const statusBody = status.stdout.endsWith('\n')
    ? status.stdout.slice(0, -1)
    : status.stdout;
  const loneIgnoredNodeModules = statusBody === '!! node_modules/';
  if (statusBody.length > 0 && !loneIgnoredNodeModules) {
    return none('dirty-worktree', null);
  }

  let preserveNodeModules: {
    readonly destination: string;
    readonly sourceIdentity: string;
    readonly parents: readonly PreservationParent[];
  } | null = null;
  let sourceIdentity: string | null = null;
  if (loneIgnoredNodeModules) {
    const nodeModules = join(worktree, 'node_modules');
    let registeredInsideNodeModules: LocalWorktreeRecord | undefined;
    try {
      if (deps.lstat(nodeModules) !== 'directory') {
        return none(
          'dirty-worktree',
          'the helper did not move node_modules/: the path is not a real directory',
        );
      }
      sourceIdentity = deps.directoryIdentity(nodeModules);
      if (sourceIdentity === null) {
        return none(
          'dirty-worktree',
          'the helper did not move node_modules/: its directory identity could not be verified',
        );
      }
      registeredInsideNodeModules = records.find((entry) =>
        isWithinRoot(
          deps.realpath(nodeModules) ?? resolve(nodeModules),
          deps.realpath(entry.path) ?? resolve(entry.path),
        ),
      );
    } catch (error) {
      return none(
        'dirty-worktree',
        `the helper did not move node_modules/: it could not inspect the directory or worktree paths: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
    if (registeredInsideNodeModules !== undefined) {
      return none(
        'dirty-worktree',
        `the helper did not move node_modules/: registered worktree ${registeredInsideNodeModules.path} lies at or inside it`,
      );
    }
  }

  const submodules = deps.git(
    ['-C', worktree, 'submodule', 'status', '--recursive'],
    primary,
  );
  if (submodules.status !== 0) {
    return none(
      'inconsistent-worktree-state',
      `git submodule status failed: ${submodules.stderr.trim()}`,
    );
  }
  if (
    submodules.stdout
      .split('\n')
      .some((line) => line.length > 0 && !line.startsWith('-'))
  ) {
    return none('submodule-worktree', null);
  }

  // git status cannot vouch for an entry marked skip-worktree or
  // assume-unchanged, so any tag other than a plain cached entry holds.
  const tagged = deps.git(['-C', worktree, 'ls-files', '-v'], primary);
  if (tagged.status !== 0) {
    return none(
      'inconsistent-worktree-state',
      `git ls-files -v failed: ${tagged.stderr.trim()}`,
    );
  }
  if (
    tagged.stdout
      .split('\n')
      .some((line) => line.length > 0 && !line.startsWith('H '))
  ) {
    return none(
      'dirty-worktree',
      'a tracked entry is marked skip-worktree or assume-unchanged',
    );
  }

  const tracked = deps.git(['-C', worktree, 'ls-files', '-z'], primary);
  if (tracked.status !== 0) {
    return none(
      'inconsistent-worktree-state',
      `git ls-files failed: ${tracked.stderr.trim()}`,
    );
  }
  const linked = findLinkedEntry(deps, worktree, parseNulList(tracked.stdout));
  if (linked !== null) {
    return none('symlink-path', linked);
  }

  if (loneIgnoredNodeModules) {
    if (sourceIdentity === null) {
      return none(
        'dirty-worktree',
        'the helper did not move node_modules/: its directory identity could not be verified',
      );
    }
    try {
      if (
        deps.inspectDirectoryPrivacy(join(worktree, 'node_modules')) ===
        'unsafe'
      ) {
        return none(
          'dirty-worktree',
          'the helper did not move node_modules/: its ownership or privacy could not be verified',
        );
      }
    } catch {
      return none(
        'dirty-worktree',
        'the helper did not move node_modules/: its ownership or privacy could not be verified',
      );
    }
    const destination = preserveDestination(
      deps,
      issueNumber,
      primary,
      records,
    );
    if (destination.hold !== null) {
      return none('dirty-worktree', destination.hold);
    }
    preserveNodeModules = {
      destination: destination.destination,
      sourceIdentity,
      parents: destination.parents,
    };
  }

  return {
    hold: null,
    worktreePresent: true,
    branchPresent: true,
    preserveNodeModules,
  };
}

/** Read-only destination validation shared by dry-run and apply. */
function preserveDestination(
  deps: F4WorktreeBranchDeps,
  issueNumber: number,
  primary: string,
  records: readonly LocalWorktreeRecord[],
): PreserveDestinationResult {
  try {
    const result = inspectPreserveDestination(
      deps,
      'f4-preserved',
      issueNumber,
      primary,
      records,
    );
    return result.hold === null
      ? result
      : {
          ...result,
          hold: `the helper did not move node_modules/: ${result.hold}`,
        };
  } catch (error) {
    return {
      destination: '',
      parents: [],
      hold: `the helper did not move node_modules/: destination check failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Create private parents, stage the source inside its worktree, and verify
 * its identity before moving it into per-user state. Restore only a verified
 * directory when the original path remains free; otherwise retain and hold.
 */
function moveNodeModules(
  deps: F4WorktreeBranchDeps,
  primary: string,
  worktree: string,
  destination: string,
  expectedIdentity: string,
  expectedParents: readonly PreservationParent[],
): {
  readonly result: PreserveNodeModulesResult | null;
  readonly hold: string | null;
} {
  const source = join(worktree, 'node_modules');
  let temporaryId: string;
  try {
    temporaryId = deps.temporaryId();
  } catch (error) {
    return {
      result: null,
      hold: `the helper did not move node_modules/: could not create a staging name: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (!/^[a-zA-Z0-9-]+$/.test(temporaryId)) {
    return {
      result: null,
      hold: 'the helper did not move node_modules/: the staging name is invalid',
    };
  }
  const staging = join(worktree, `.idd-f4-node_modules-${temporaryId}`);
  const parents = new Map(
    expectedParents.map(({ path, identity }) => [path, identity]),
  );
  for (const [path, identity] of parents) {
    const changed = checkPreservationParents(deps, parents);
    if (changed !== null)
      return {
        result: null,
        hold: `the helper did not move node_modules/: ${changed}`,
      };
    try {
      if (identity === null) {
        deps.mkdir(path, 0o700);
        const createdIdentity =
          deps.lstat(path) === 'directory'
            ? deps.directoryIdentity(path)
            : null;
        if (createdIdentity === null)
          throw new Error('created directory identity is unavailable');
        parents.set(path, createdIdentity);
      }
      deps.ensurePrivateDirectory(path);
      const changedAfter = checkPreservationParents(deps, parents);
      if (changedAfter !== null) throw new Error(changedAfter);
    } catch (error) {
      return {
        result: null,
        hold: `the helper did not move node_modules/: could not prepare ${path}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  let destinationKind: LstatKind;
  try {
    destinationKind = deps.lstat(destination);
  } catch (error) {
    return {
      result: null,
      hold: `the helper did not move node_modules/: could not inspect destination ${destination}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (destinationKind !== 'absent') {
    return {
      result: null,
      hold: `the helper did not move node_modules/: destination already exists at ${destination}`,
    };
  }
  let stagingKind: LstatKind;
  try {
    stagingKind = deps.lstat(staging);
  } catch (error) {
    return {
      result: null,
      hold: `the helper did not move node_modules/: could not inspect staging path ${staging}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  if (stagingKind !== 'absent') {
    return {
      result: null,
      hold: `the helper did not move node_modules/: staging path already exists at ${staging}`,
    };
  }
  if (deps.lstat(source) !== 'directory') {
    return {
      result: null,
      hold: 'the helper did not move node_modules/: the source path is no longer a real directory',
    };
  }
  if (deps.directoryIdentity(source) !== expectedIdentity) {
    return {
      result: null,
      hold: 'the helper did not move node_modules/: the source directory changed after inspection',
    };
  }
  try {
    if (deps.inspectDirectoryPrivacy(source) === 'unsafe') {
      return {
        result: null,
        hold: 'the helper did not move node_modules/: its ownership or privacy could not be verified',
      };
    }
  } catch {
    return {
      result: null,
      hold: 'the helper did not move node_modules/: its ownership or privacy could not be verified',
    };
  }
  // Recheck immediately before the path-based rename. The staged object is
  // checked again after rename. A detected replacement holds; these separate
  // path operations do not serialize another process changing the paths.
  if (
    deps.lstat(source) !== 'directory' ||
    deps.directoryIdentity(source) !== expectedIdentity
  ) {
    return {
      result: null,
      hold: 'the helper did not move node_modules/: the source directory changed before the move',
    };
  }
  try {
    deps.rename(source, staging);
  } catch (error) {
    return {
      result: null,
      hold: `the helper did not move node_modules/: staging rename failed: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  let stagedIdentity: string | null;
  try {
    stagedIdentity =
      deps.lstat(staging) === 'directory'
        ? deps.directoryIdentity(staging)
        : null;
  } catch {
    stagedIdentity = null;
  }
  if (stagedIdentity !== expectedIdentity) {
    return {
      result: null,
      hold: restoreNodeModulesAfterRace(
        deps,
        staging,
        source,
        expectedIdentity,
        `the staged source identity changed; expected ${expectedIdentity}, observed ${stagedIdentity ?? 'unavailable'}`,
      ),
    };
  }
  try {
    if (deps.inspectDirectoryPrivacy(staging) === 'unsafe') {
      return {
        result: null,
        hold: restoreNodeModulesAfterRace(
          deps,
          staging,
          source,
          expectedIdentity,
          'the staged source ownership or privacy could not be verified',
        ),
      };
    }
    deps.ensurePrivateDirectory(staging);
  } catch (error) {
    return {
      result: null,
      hold: restoreNodeModulesAfterRace(
        deps,
        staging,
        source,
        expectedIdentity,
        `the staged source could not be secured: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }
  try {
    if (
      deps.lstat(staging) !== 'directory' ||
      deps.directoryIdentity(staging) !== expectedIdentity ||
      deps.lstat(source) !== 'absent'
    ) {
      return {
        result: null,
        hold: restoreNodeModulesAfterRace(
          deps,
          staging,
          source,
          expectedIdentity,
          'the staged source identity or original path changed before preservation',
        ),
      };
    }
    const changedParent = checkPreservationParents(deps, parents);
    if (changedParent !== null) throw new Error(changedParent);
    deps.rename(staging, destination);
  } catch (error) {
    return {
      result: null,
      hold: restoreNodeModulesAfterRace(
        deps,
        staging,
        source,
        expectedIdentity,
        `rename to ${destination} failed: ${error instanceof Error ? error.message : String(error)}`,
      ),
    };
  }
  try {
    const changedParent = checkPreservationParents(deps, parents);
    if (changedParent !== null) throw new Error(changedParent);
    if (
      deps.lstat(destination) !== 'directory' ||
      deps.directoryIdentity(destination) !== expectedIdentity
    ) {
      return {
        result: null,
        hold: restoreOrLockNodeModulesAfterRace(
          deps,
          primary,
          worktree,
          destination,
          source,
          expectedIdentity,
          'the preserved source identity changed during the final move',
        ),
      };
    }
    deps.ensurePrivateDirectory(destination);
  } catch (error) {
    const hold = restoreOrLockNodeModulesAfterRace(
      deps,
      primary,
      worktree,
      destination,
      source,
      expectedIdentity,
      `the preserved directory could not be secured: ${error instanceof Error ? error.message : String(error)}`,
    );
    return {
      result: null,
      hold,
    };
  }
  return {
    result: { destination },
    hold: null,
  };
}

/** Restore a raced or refused object without overwriting a new source path. */
function restoreNodeModulesAfterRace(
  deps: F4WorktreeBranchDeps,
  movedPath: string,
  source: string,
  expectedIdentity: string,
  reason: string,
): string {
  try {
    const movedKind = deps.lstat(movedPath);
    if (movedKind === 'absent') {
      return `the helper did not move node_modules/: ${reason}; the staged path is absent and no automatic recovery was possible`;
    }
    if (movedKind !== 'directory') {
      return `the helper did not move node_modules/: ${reason}; ${movedPath} was retained because it is not a real directory`;
    }
    const movedIdentity = deps.directoryIdentity(movedPath);
    if (movedIdentity !== expectedIdentity) {
      return `the helper did not move node_modules/: ${reason}; ${movedPath} was retained because its directory identity did not match the expected source`;
    }
    if (deps.lstat(source) !== 'absent') {
      return `the helper did not move node_modules/: ${reason}; ${movedPath} was retained because ${source} is occupied`;
    }
    deps.rename(movedPath, source);
    return `the helper did not move node_modules/: ${reason}; the moved object was restored to ${source}`;
  } catch (error) {
    return `the helper did not move node_modules/: ${reason}; automatic restoration failed and the object remains at ${movedPath}: ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** Restore a refused move, or persist a hold if restoration cannot be verified. */
function restoreOrLockNodeModulesAfterRace(
  deps: F4WorktreeBranchDeps,
  primary: string,
  worktree: string,
  movedPath: string,
  source: string,
  expectedIdentity: string,
  reason: string,
): string {
  const restoration = restoreNodeModulesAfterRace(
    deps,
    movedPath,
    source,
    expectedIdentity,
    reason,
  );
  try {
    if (
      deps.lstat(source) === 'directory' &&
      deps.directoryIdentity(source) === expectedIdentity &&
      deps.lstat(movedPath) === 'absent'
    ) {
      return restoration;
    }
  } catch {
    // An unverified restore keeps the worktree locked below.
  }
  let lock: GitResult;
  try {
    lock = deps.git(
      [
        'worktree',
        'lock',
        '--reason',
        `F4 node_modules recovery required for worktree ${worktree}`,
        worktree,
      ],
      primary,
    );
  } catch (error) {
    return `${restoration}; the helper could not persist a worktree lock: ${error instanceof Error ? error.message : String(error)}`;
  }
  if (lock.status === 0) {
    return `${restoration}; the worktree was locked to prevent a later cleanup from removing the recovery state`;
  }
  return `${restoration}; the helper could not persist a worktree lock: ${lock.stderr.trim()}`;
}

/**
 * The first tracked entry whose path, or any ancestor inside the worktree,
 * is a symlink, or whose symlink target resolves outside the worktree. Null
 * when every entry is clean.
 */
function findLinkedEntry(
  deps: F4WorktreeBranchDeps,
  worktree: string,
  entries: readonly string[],
): string | null {
  const root = resolve(worktree);
  const kinds = new Map<string, LstatKind>();
  const kindOf = (path: string): LstatKind => {
    const cached = kinds.get(path);
    if (cached !== undefined) {
      return cached;
    }
    const kind = deps.lstat(path);
    kinds.set(path, kind);
    return kind;
  };
  for (const entry of entries) {
    const full = resolve(root, entry);
    if (!isWithinRoot(root, full)) {
      return `${entry} resolves outside the worktree`;
    }
    // Strict ancestors only: the entry itself may be a symlink whose target
    // stays inside the worktree, which the second loop allows.
    const parts = ancestorChain(dirname(full)).filter(
      (path) => isWithinRoot(root, path) && path !== root,
    );
    for (const part of parts) {
      if (kindOf(part) === 'symlink') {
        return `${entry} runs through the symlink ${part}`;
      }
    }
  }
  // Judge each symlink by the real path it resolves to, so a chain of links
  // that climbs out of the worktree is caught, not only a direct target.
  const rootReal = deps.realpath(root) ?? root;
  for (const entry of entries) {
    const full = resolve(root, entry);
    if (kindOf(full) === 'symlink') {
      const real = deps.realpath(full);
      if (real === null || !isWithinRoot(rootReal, real)) {
        return `${entry} is a symlink that resolves outside the worktree, or does not resolve`;
      }
    }
  }
  return null;
}

/** Step 6: the remote branch, once the local branch is settled. */
function runStep6(
  input: F4WorktreeBranchInput,
  deps: F4WorktreeBranchDeps,
  proof: ProofValues,
  branch: string,
  steps: F4StepRecord[],
  finish: (
    status: F4ReportStatus,
    failedAt: { index: number; step: StepName } | null,
    stop: { reason: string; nextAction: string } | null,
  ) => F4WorktreeBranchReport,
  holdAt: (
    index: number,
    step: StepName,
    phase: string | null,
    hold: Hold,
  ) => F4WorktreeBranchReport,
  failAt: (
    index: number,
    step: StepName,
    phase: string | null,
    error: FlowError,
  ) => F4WorktreeBranchReport,
): F4WorktreeBranchReport {
  const autoDelete = deps.deleteBranchOnMerge();
  if (autoDelete === null) {
    return holdAt(6, 'step-6', null, {
      code: 'delete-setting-unreadable',
      detail: null,
    });
  }
  if (autoDelete) {
    steps.push(
      stepRecord('step-6', 'skipped', {
        detail: 'GitHub deletes the branch on merge',
      }),
    );
    return finish(input.apply ? 'complete' : 'dry-run', null, null);
  }
  const dry = deps.remoteDelete('dry-run', branch, proof.head);
  if (dry === null) {
    return holdAt(6, 'step-6', null, {
      code: 'remote-delete-unreadable',
      detail: null,
    });
  }
  if (dry.action === 'already-absent') {
    steps.push(
      stepRecord('step-6', 'done', {
        detail: 'the remote branch is already absent',
      }),
    );
    return finish(input.apply ? 'complete' : 'dry-run', null, null);
  }
  if (dry.action !== 'would-delete') {
    return holdAt(6, 'step-6', null, {
      code: dry.action as RemoteDeleteHold,
      detail: dry.detail,
    });
  }
  if (!input.apply) {
    steps.push(stepRecord('step-6', 'would-run', { detail: dry.detail }));
    return finish('dry-run', null, null);
  }
  let applied: RemoteBranchDeleteVerdict | null;
  try {
    applied = deps.remoteDelete('apply', branch, proof.head);
  } catch (error) {
    return failAt(6, 'step-6', null, {
      kind: 'failed',
      detail: error instanceof Error ? error.message : String(error),
    });
  }
  if (applied === null) {
    return holdAt(6, 'step-6', null, {
      code: 'remote-delete-unreadable',
      detail: null,
    });
  }
  if (applied.action === 'deleted' || applied.action === 'already-absent') {
    steps.push(stepRecord('step-6', 'done', { detail: applied.action }));
    return finish('complete', null, null);
  }
  return holdAt(6, 'step-6', null, {
    code: applied.action as RemoteDeleteHold,
    detail: applied.detail,
  });
}
