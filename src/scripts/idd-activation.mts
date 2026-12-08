#!/usr/bin/env node
// idd-generated-from: src/scripts/idd-activation.mts
//
// The scripts/idd-activation.mjs copy is generated from this file by
// `pnpm run build`. Edit this source, never the generated copy.

// Read-only activation gate for the user-global IDD entry text (#3821).
// It makes no network calls and writes nothing.

import { execFileSync } from 'node:child_process';
import { lstatSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseCliArgs } from './cli-args.mts';
import {
  type DistributionRoutingResult,
  type DistributionSelectionOptions,
  inspectDistributionRouting,
  inspectRepositoryOptInSelection,
} from './distribution-selection.mts';
import {
  applyHelperCliOutcomeWhenDisabled,
  type HelperCliResult,
  isHelperErrorEnvelopeEnabled,
  markCliUsageError,
  runHelperCli,
} from './helper-cli-runner.mts';
import {
  isQualifiedConfigRoot,
  loadUserGlobalPolicyDocument,
} from './idd-config.mts';
import {
  deriveRepositoryIdentity,
  type GitTextRunner,
  resolveLayeredPolicy,
} from './layered-policy.mts';
import { resolveInstructionsSource } from './policy-helpers.mts';

const INSTRUCTION_ENTRY =
  '.github/instructions/idd-overview-core.instructions.md';
const INSTRUCTIONS_DIR = '.github/instructions';
const REPOSITORY_SKILLS_DIR = '.claude/skills';
const DEFAULT_CONFIG_PATH = '.github/idd/config.json';

export type ActivationTier =
  | 'repository-local'
  | 'user-global-override'
  | 'none';

export interface ActivationResult {
  active: boolean;
  tier: ActivationTier;
  instructionsRoot: string | null;
  reason: string;
  selection?: {
    status: 'ready' | 'binding-required' | 'not-ready';
    recovery: string;
    reason?: string;
    report?: DistributionRoutingResult['report'];
    repositorySkillsRoot?: string;
  };
}

export interface ActivationOptions {
  cwd: string;
  env?: NodeJS.ProcessEnv;
  homedir?: string;
  runGit?: GitTextRunner;
  sessionId?: string;
  inspectRouting?: (
    options: DistributionSelectionOptions,
  ) => DistributionRoutingResult;
}

/**
 * Resolve the installed payload directory. `XDG_DATA_HOME` wins when it is a
 * qualified root; otherwise `$HOME/.local/share`. A relative value is ignored
 * the same way `resolveUserGlobalConfigPath` ignores a relative
 * `XDG_CONFIG_HOME`. Returns `undefined` when neither root is usable.
 */
export function resolveInstalledPayloadRoot(options?: {
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}): string | undefined {
  const env = options?.env ?? process.env;
  const xdg =
    typeof env.XDG_DATA_HOME === 'string' ? env.XDG_DATA_HOME.trim() : '';
  if (xdg.length > 0 && isQualifiedConfigRoot(xdg)) {
    return join(xdg, 'idd-skill', 'current');
  }
  const homeCandidate =
    typeof options?.homedir === 'string' && options.homedir.length > 0
      ? options.homedir
      : typeof env.HOME === 'string'
        ? env.HOME
        : '';
  const home = homeCandidate.trim();
  if (home.length === 0 || !isQualifiedConfigRoot(home)) return undefined;
  return join(home, '.local', 'share', 'idd-skill', 'current');
}

/** Resolve the legacy current root only for non-session internal callers. */
function readyPayloadRoot(options: {
  env?: NodeJS.ProcessEnv;
  homedir?: string;
}): { root: string } | { reason: string } {
  const root = resolveInstalledPayloadRoot(options);
  if (root === undefined) return { reason: 'payload-root-unresolved' };
  if (!isRegularFile(join(root, INSTRUCTION_ENTRY))) {
    return { reason: 'payload-not-installed' };
  }
  return { root };
}

/**
 * Run git from `cwd` with inherited `GIT_*` variables removed. A variable
 * such as `GIT_DIR` would redirect every query to another repository, so the
 * repository must be found from the working directory alone.
 */
function defaultGitRunner(args: string[], cwd: string): string {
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

/** A directory at the instruction path cannot be opened as the overview. */
function isRegularFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function inactive(reason: string): ActivationResult {
  return { active: false, tier: 'none', instructionsRoot: null, reason };
}

/** Apply the activation rules in order and return the first match. */
function computeActivationOptIn(options: ActivationOptions): ActivationResult {
  const runGit = options.runGit ?? defaultGitRunner;
  const cwd = resolve(options.cwd);

  let topLevel: string;
  try {
    const inside = runGit(['rev-parse', '--is-inside-work-tree'], cwd).trim();
    if (inside !== 'true') return inactive('not-a-git-work-tree');
    topLevel = runGit(['rev-parse', '--show-toplevel'], cwd).trim();
  } catch {
    return inactive('not-a-git-work-tree');
  }
  if (topLevel.length === 0) return inactive('not-a-git-work-tree');

  if (isRegularFile(join(topLevel, INSTRUCTION_ENTRY))) {
    return {
      active: true,
      tier: 'repository-local',
      instructionsRoot: topLevel,
      reason: 'repository-instruction-files',
    };
  }

  const policyFiles = [
    join(topLevel, '.github', 'idd', 'config.json'),
    join(topLevel, 'idd-policy.json'),
  ];
  if (policyFiles.some(isRegularFile)) {
    return {
      active: true,
      tier: 'repository-local',
      instructionsRoot: null,
      reason: 'repository-policy-minimal-import',
    };
  }

  const userGlobal = loadUserGlobalPolicyDocument(options);
  if (userGlobal.status === 'present') {
    const identity = deriveRepositoryIdentity({ cwd: topLevel, runGit });
    const resolved = resolveLayeredPolicy({
      localDocument: { exists: false },
      identity,
      userGlobalConfig: userGlobal.config,
    });
    if (resolved.selectedOverrideIndex !== null) {
      return {
        active: true,
        tier: 'user-global-override',
        instructionsRoot: null,
        reason: 'user-global-override-match',
      };
    }
  }

  return inactive('no-activation-rule');
}

/**
 * Walk `relDir` under `topLevel` without following links. Every ancestor must
 * be a real directory, and every entry must be a real directory or a regular
 * file. Any other kind, a missing directory, or an unreadable entry throws or
 * returns `null`, which the caller reads as no opt-in.
 */
function walkRegularFiles(
  topLevel: string,
  relDir: string,
): Set<string> | null {
  let current = topLevel;
  for (const part of relDir.split('/')) {
    current = join(current, part);
    if (!lstatSync(current).isDirectory()) return null;
  }
  const files = new Set<string>();
  const visit = (dir: string, rel: string): boolean => {
    for (const name of readdirSync(dir).sort()) {
      const path = join(dir, name);
      const relPath = `${rel}/${name}`;
      const kind = lstatSync(path);
      if (kind.isDirectory()) {
        if (!visit(path, relPath)) return false;
      } else if (kind.isFile()) {
        files.add(relPath);
      } else {
        return false;
      }
    }
    return true;
  };
  return visit(current, relDir) ? files : null;
}

/**
 * The instruction-file decision of the repository opt-in (#5467, #5496). A
 * match carries the accepted commit, which is the default-branch commit or its
 * branch point; a mismatch means the checkout matches neither.
 */
type OptInDecision =
  | { kind: 'no-opt-in' }
  // `commit` is the accepted candidate; `defaultCommit` is always the
  // default-branch commit, so the skill check knows whether to try the branch
  // point (#5497).
  | { kind: 'match'; commit: string; defaultCommit: string }
  | { kind: 'mismatch' };

const NO_OPT_IN: OptInDecision = { kind: 'no-opt-in' };

/** Object IDs of a commit's files under one directory, by path. */
type InstructionTree = Map<string, string>;

/**
 * One commit's tree under `dir`, or `null` when a structural rule fails: a
 * non-blob entry, or a mode other than 100644 or 100755. The listing is
 * NUL-separated, so a raw path with quotes or non-ASCII bytes is read as it is
 * stored.
 */
function treeUnder(
  runGit: GitTextRunner,
  topLevel: string,
  commit: string,
  dir: string,
): InstructionTree | null {
  const listing = runGit(
    ['--no-lazy-fetch', 'ls-tree', '-r', '-z', commit, '--', dir],
    topLevel,
  );
  const tree: InstructionTree = new Map();
  for (const entry of listing.split('\0')) {
    if (entry === '') continue;
    const match = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/u.exec(entry);
    if (
      match === null ||
      match[2] !== 'blob' ||
      (match[1] !== '100644' && match[1] !== '100755')
    ) {
      return null;
    }
    tree.set(match[4] as string, match[3] as string);
  }
  return tree;
}

/**
 * One commit's instruction tree, or `null` when a structural rule fails or the
 * core file is missing.
 */
function instructionTreeOf(
  runGit: GitTextRunner,
  topLevel: string,
  commit: string,
): InstructionTree | null {
  const tree = treeUnder(runGit, topLevel, commit, INSTRUCTIONS_DIR);
  return tree?.has(INSTRUCTION_ENTRY) === true ? tree : null;
}

/** Whether the checkout's instruction files have the same paths and object IDs. */
function checkoutMatchesTree(
  runGit: GitTextRunner,
  topLevel: string,
  tree: InstructionTree,
  checkout: Set<string>,
): boolean {
  if (checkout.size !== tree.size) return false;
  for (const [path, oid] of tree) {
    if (!checkout.has(path)) return false;
    const actual = runGit(
      ['--no-lazy-fetch', 'hash-object', '--no-filters', '--', path],
      topLevel,
    ).trim();
    if (actual !== oid) return false;
  }
  return true;
}

/**
 * The merge bases of HEAD and the default-branch commit. No common ancestor is
 * an empty list, which git reports with exit status 1. Any other failed call is
 * a read error and throws, so the whole decision stays fail-closed (#5496).
 */
function mergeBasesOf(
  runGit: GitTextRunner,
  topLevel: string,
  defaultCommit: string,
): string[] {
  try {
    return runGit(
      ['--no-lazy-fetch', 'merge-base', '--all', 'HEAD', defaultCommit],
      topLevel,
    )
      .split('\n')
      .filter((line) => line !== '');
  } catch (error) {
    if ((error as { status?: unknown }).status === 1) return [];
    throw error;
  }
}

/**
 * Whether `path` is in `commit`'s tree. Absence is false; a read error throws,
 * so it is never mistaken for a missing file (#5496).
 */
function pathExistsAt(
  runGit: GitTextRunner,
  topLevel: string,
  commit: string,
  path: string,
): boolean {
  return (
    runGit(
      ['--no-lazy-fetch', 'ls-tree', '-z', commit, '--', path],
      topLevel,
    ) !== ''
  );
}

/**
 * The branch point that may stand in for the default branch (#5496): the only
 * merge base of HEAD and the default-branch commit, when it lies on that
 * commit's first-parent history and its own configuration opts in. Each of
 * these absences is a fact and yields `null`. A failed read throws instead, so
 * the decision stays fail-closed.
 */
function branchPointOf(
  runGit: GitTextRunner,
  topLevel: string,
  defaultCommit: string,
): string | null {
  const bases = mergeBasesOf(runGit, topLevel, defaultCommit);
  if (bases.length !== 1) return null;
  const base = bases[0] as string;
  if (!/^[0-9a-f]{40,64}$/u.test(base) || base === defaultCommit) return null;
  // Bounded: lists only the first-parent commits from the default branch down
  // to the branch point, never the whole history.
  const firstParent = runGit(
    [
      '--no-lazy-fetch',
      'rev-list',
      '--first-parent',
      defaultCommit,
      '--not',
      `${base}^@`,
    ],
    topLevel,
  ).split('\n');
  if (!firstParent.includes(base)) return null;
  if (!pathExistsAt(runGit, topLevel, base, DEFAULT_CONFIG_PATH)) return null;
  const text = runGit(
    ['--no-lazy-fetch', 'show', `${base}:${DEFAULT_CONFIG_PATH}`],
    topLevel,
  );
  let config: unknown;
  try {
    config = JSON.parse(text);
  } catch {
    // Unparseable configuration is a fact about the branch point: it is not
    // an opt-in, so the candidate is dropped.
    return null;
  }
  return resolveInstructionsSource(config) === 'repository-local' ? base : null;
}

/**
 * Whether a branch point's instruction tree equals the checkout. A failed read
 * throws and so stays fail-closed; only a readable mismatch drops the candidate
 * (#5496).
 */
function branchPointMatches(
  runGit: GitTextRunner,
  topLevel: string,
  pointCommit: string,
  checkout: Set<string>,
): boolean {
  const pointTree = instructionTreeOf(runGit, topLevel, pointCommit);
  return (
    pointTree !== null &&
    checkoutMatchesTree(runGit, topLevel, pointTree, checkout)
  );
}

/**
 * The instruction-file decision of the opt-in (#5467, #5496): the default-branch
 * configuration and tree, then the checkout. Every git call runs from the
 * repository top level with `--no-lazy-fetch`, so a blobless clone never
 * fetches. A structural violation in the default-branch tree or in the checkout
 * walk, and any failed read, is no opt-in.
 */
function defaultBranchOptsIn(
  runGit: GitTextRunner,
  topLevel: string,
): OptInDecision {
  try {
    const ref = runGit(
      [
        '--no-lazy-fetch',
        'symbolic-ref',
        '--quiet',
        'refs/remotes/origin/HEAD',
      ],
      topLevel,
    ).replace(/\n$/u, '');
    if (!/^refs\/remotes\/origin\/\S+$/u.test(ref)) return NO_OPT_IN;
    // Resolve the ref once, so the configuration and the tree come from the
    // same commit even if a fetch moves the ref between two reads.
    const commit = runGit(
      [
        '--no-lazy-fetch',
        'rev-parse',
        '--verify',
        '--quiet',
        `${ref}^{commit}`,
      ],
      topLevel,
    ).trim();
    if (!/^[0-9a-f]{40,64}$/u.test(commit)) return NO_OPT_IN;
    const config: unknown = JSON.parse(
      runGit(
        ['--no-lazy-fetch', 'show', `${commit}:${DEFAULT_CONFIG_PATH}`],
        topLevel,
      ),
    );
    if (resolveInstructionsSource(config) !== 'repository-local') {
      return NO_OPT_IN;
    }
    const tree = instructionTreeOf(runGit, topLevel, commit);
    if (tree === null) return NO_OPT_IN;
    const checkout = walkRegularFiles(topLevel, INSTRUCTIONS_DIR);
    if (checkout === null) return NO_OPT_IN;
    if (checkoutMatchesTree(runGit, topLevel, tree, checkout)) {
      return { kind: 'match', commit, defaultCommit: commit };
    }
    const pointCommit = branchPointOf(runGit, topLevel, commit);
    if (
      pointCommit !== null &&
      branchPointMatches(runGit, topLevel, pointCommit, checkout)
    ) {
      return { kind: 'match', commit: pointCommit, defaultCommit: commit };
    }
    return { kind: 'mismatch' };
  } catch {
    return NO_OPT_IN;
  }
}

/**
 * Both steps of the repository instructions opt-in (#5467): the instruction-file
 * decision, then the receipt status and policy diagnostic. Only a verified or
 * absent receipt, with no diagnostic and a resolved data root, lets a match or
 * a mismatch stand. Every other outcome keeps today's output.
 */
function repositoryInstructionsOptIn(
  options: ActivationOptions,
  sessionId: string,
  topLevel: string,
): OptInDecision {
  const runGit = options.runGit ?? defaultGitRunner;
  const decision = defaultBranchOptsIn(runGit, topLevel);
  if (decision.kind === 'no-opt-in') return NO_OPT_IN;
  let selection: ReturnType<typeof inspectRepositoryOptInSelection>;
  try {
    selection = inspectRepositoryOptInSelection({
      cwd: options.cwd,
      sessionId,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.homedir === undefined ? {} : { homedir: options.homedir }),
      ...(options.runGit === undefined ? {} : { runGit: options.runGit }),
    });
  } catch {
    return NO_OPT_IN;
  }
  const settled =
    selection !== null &&
    selection.policyDiagnostic === null &&
    (selection.receiptStatus === 'verified' ||
      selection.receiptStatus === 'absent');
  return settled ? decision : NO_OPT_IN;
}

/**
 * Whether a commit's tree under `dir` is structurally valid, not empty, and
 * has the same paths and object IDs as the checkout's files there.
 */
function nonEmptyTreeMatches(
  runGit: GitTextRunner,
  topLevel: string,
  commit: string,
  dir: string,
  checkout: Set<string>,
): boolean {
  const tree = treeUnder(runGit, topLevel, commit, dir);
  return (
    tree !== null &&
    tree.size > 0 &&
    checkoutMatchesTree(runGit, topLevel, tree, checkout)
  );
}

/** Whether the checkout's skill files have the same paths and object IDs as a commit. */
function skillsTreeMatches(
  runGit: GitTextRunner,
  topLevel: string,
  commit: string,
  checkout: Set<string>,
): boolean {
  return nonEmptyTreeMatches(
    runGit,
    topLevel,
    commit,
    REPOSITORY_SKILLS_DIR,
    checkout,
  );
}

/**
 * The checkout's skill root, when one accepted candidate has the same skill
 * tree as the checkout (#5497). It tries the accepted candidate first. Only
 * when the default branch was accepted and its skills differ does it try the
 * branch point, which must also match the instruction files. A structural
 * violation, a missing skill directory, or any thrown error returns
 * `undefined`, which omits only the skill root and never changes the status.
 */
function repositorySkillsRootOf(
  runGit: GitTextRunner,
  topLevel: string,
  decision: { commit: string; defaultCommit: string },
): string | undefined {
  try {
    const checkout = walkRegularFiles(topLevel, REPOSITORY_SKILLS_DIR);
    if (checkout === null) return undefined;
    const root = join(topLevel, '.claude', 'skills');
    if (skillsTreeMatches(runGit, topLevel, decision.commit, checkout)) {
      return root;
    }
    if (decision.commit !== decision.defaultCommit) return undefined;
    const pointCommit = branchPointOf(runGit, topLevel, decision.defaultCommit);
    if (pointCommit === null) return undefined;
    const instructions = walkRegularFiles(topLevel, INSTRUCTIONS_DIR);
    if (
      instructions === null ||
      !branchPointMatches(runGit, topLevel, pointCommit, instructions)
    ) {
      return undefined;
    }
    return skillsTreeMatches(runGit, topLevel, pointCommit, checkout)
      ? root
      : undefined;
  } catch {
    return undefined;
  }
}

/** The shipped skill bundles, which a repository-local session reads (#5585). */
const SHIPPED_SKILLS_DIR = 'skills';

/** The directories the repository instruction check compares (#5585). */
const CHECKED_DIRS = [
  INSTRUCTIONS_DIR,
  REPOSITORY_SKILLS_DIR,
  SHIPPED_SKILLS_DIR,
] as const;

/**
 * The result of {@link checkRepositoryInstructions} (#5585). `commit` is the
 * accepted commit of a match. `defaultCommit` is the commit that
 * `refs/remotes/origin/HEAD` resolved to, read once for the whole comparison,
 * or `null` when it did not resolve.
 */
export type RepositoryInstructionsCheck =
  | { verdict: 'match'; commit: string; defaultCommit: string }
  | { verdict: 'mismatch'; commit: null; defaultCommit: string }
  | { verdict: 'unknown'; commit: null; defaultCommit: string | null };

/**
 * The commit `refs/remotes/origin/HEAD` names, resolved once, or `null` when
 * the ref is missing or does not name a commit. It makes the same reads as
 * `defaultBranchOptsIn`, which keeps its own copy so the activation gate is
 * unchanged.
 */
function resolveDefaultBranchCommit(
  runGit: GitTextRunner,
  topLevel: string,
): string | null {
  let ref: string;
  try {
    ref = runGit(
      [
        '--no-lazy-fetch',
        'symbolic-ref',
        '--quiet',
        'refs/remotes/origin/HEAD',
      ],
      topLevel,
    ).replace(/\n$/u, '');
  } catch {
    return null;
  }
  if (!/^refs\/remotes\/origin\/\S+$/u.test(ref)) return null;
  let commit: string;
  try {
    commit = runGit(
      [
        '--no-lazy-fetch',
        'rev-parse',
        '--verify',
        '--quiet',
        `${ref}^{commit}`,
      ],
      topLevel,
    ).trim();
  } catch {
    return null;
  }
  return /^[0-9a-f]{40,64}$/u.test(commit) ? commit : null;
}

/**
 * Whether one candidate commit has the checkout's files under every checked
 * directory: the instruction tree given, and a valid, non-empty tree under
 * each skill directory (#5585).
 */
function candidateMatches(
  runGit: GitTextRunner,
  topLevel: string,
  commit: string,
  instructions: InstructionTree,
  checkout: ReadonlyMap<string, Set<string>>,
): boolean {
  const checkoutInstructions = checkout.get(INSTRUCTIONS_DIR);
  if (
    checkoutInstructions === undefined ||
    !checkoutMatchesTree(runGit, topLevel, instructions, checkoutInstructions)
  ) {
    return false;
  }
  for (const dir of [REPOSITORY_SKILLS_DIR, SHIPPED_SKILLS_DIR]) {
    const files = checkout.get(dir);
    if (
      files === undefined ||
      !nonEmptyTreeMatches(runGit, topLevel, commit, dir, files)
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Compare the checkout's `.github/instructions/`, `.claude/skills/`, and
 * `skills/` files with a reviewed tree, without an installed build (#5585).
 *
 * It applies the activation gate's comparison (#5467, #5496, #5497) with one
 * condition dropped: the default branch's configuration need not set
 * `instructionsSource: repository-local`. The default-branch commit is tried
 * first, then the branch point from `branchPointOf`, which keeps every one of
 * its conditions, the branch point's own opt-in included. One commit must
 * match all three directories.
 *
 * Every git read runs with `--no-lazy-fetch`, so a blobless clone never
 * fetches, and the default runner removes every inherited `GIT_*` variable.
 * A failed read, a missing `refs/remotes/origin/HEAD`, a directory outside a
 * work tree, a structural failure in the default branch's instruction tree, or
 * a missing directory or non-regular entry in the checkout is `unknown`.
 */
export function checkRepositoryInstructions(
  cwd: string,
  runGit: GitTextRunner = defaultGitRunner,
): RepositoryInstructionsCheck {
  let defaultCommit: string | null = null;
  try {
    const start = resolve(cwd);
    const inside = runGit(['rev-parse', '--is-inside-work-tree'], start).trim();
    if (inside !== 'true') {
      return { verdict: 'unknown', commit: null, defaultCommit };
    }
    const topLevel = runGit(['rev-parse', '--show-toplevel'], start).trim();
    if (topLevel.length === 0) {
      return { verdict: 'unknown', commit: null, defaultCommit };
    }
    defaultCommit = resolveDefaultBranchCommit(runGit, topLevel);
    if (defaultCommit === null) {
      return { verdict: 'unknown', commit: null, defaultCommit };
    }
    const defaultInstructions = instructionTreeOf(
      runGit,
      topLevel,
      defaultCommit,
    );
    if (defaultInstructions === null) {
      return { verdict: 'unknown', commit: null, defaultCommit };
    }
    const checkout = new Map<string, Set<string>>();
    for (const dir of CHECKED_DIRS) {
      const files = walkRegularFiles(topLevel, dir);
      if (files === null) {
        return { verdict: 'unknown', commit: null, defaultCommit };
      }
      checkout.set(dir, files);
    }
    if (
      candidateMatches(
        runGit,
        topLevel,
        defaultCommit,
        defaultInstructions,
        checkout,
      )
    ) {
      return { verdict: 'match', commit: defaultCommit, defaultCommit };
    }
    const pointCommit = branchPointOf(runGit, topLevel, defaultCommit);
    if (pointCommit !== null) {
      const pointInstructions = instructionTreeOf(
        runGit,
        topLevel,
        pointCommit,
      );
      if (
        pointInstructions !== null &&
        candidateMatches(
          runGit,
          topLevel,
          pointCommit,
          pointInstructions,
          checkout,
        )
      ) {
        return { verdict: 'match', commit: pointCommit, defaultCommit };
      }
    }
    return { verdict: 'mismatch', commit: null, defaultCommit };
  } catch {
    return { verdict: 'unknown', commit: null, defaultCommit };
  }
}

/** Preserve the legacy payload-served result for existing read-only callers. */
export function computeActivation(
  options: ActivationOptions,
): ActivationResult {
  const activation = computeActivationOptIn(options);
  if (
    !activation.active ||
    activation.reason === 'repository-instruction-files'
  ) {
    return activation;
  }
  const payload = readyPayloadRoot(options);
  if (!('root' in payload)) return inactive(payload.reason);
  return { ...activation, instructionsRoot: payload.root };
}

/** Attach the session-bound routing decision used by the installed entry. */
export function computeActivationForSession(
  options: ActivationOptions,
): ActivationResult {
  const activation = computeActivationOptIn(options);
  if (!activation.active) return activation;
  const sessionId = options.sessionId;
  if (
    typeof sessionId !== 'string' ||
    sessionId.trim() === '' ||
    /[\r\n\0]/u.test(sessionId)
  ) {
    return {
      ...activation,
      instructionsRoot: null,
      selection: {
        status: 'not-ready',
        recovery: 'inspect',
        reason: 'session-id-required',
      },
    };
  }
  const optIn: OptInDecision =
    activation.reason === 'repository-instruction-files' &&
    activation.instructionsRoot !== null
      ? repositoryInstructionsOptIn(
          options,
          sessionId,
          activation.instructionsRoot,
        )
      : NO_OPT_IN;
  if (optIn.kind === 'match' && activation.instructionsRoot !== null) {
    const repositorySkillsRoot = repositorySkillsRootOf(
      options.runGit ?? defaultGitRunner,
      activation.instructionsRoot,
      optIn,
    );
    return {
      ...activation,
      selection: {
        status: 'ready',
        recovery: 'none',
        reason: 'repository-instructions-opt-in',
        ...(repositorySkillsRoot === undefined ? {} : { repositorySkillsRoot }),
      },
    };
  }
  const routed = routeSessionSelection(options, sessionId, activation);
  // A mismatch replaces only the migration outcome. Every other routing result,
  // including a payload-served ready or binding-required, is returned unchanged.
  if (
    optIn.kind === 'mismatch' &&
    routed.selection?.status === 'not-ready' &&
    routed.selection.reason === 'migration-required' &&
    routed.selection.recovery === 'migrate'
  ) {
    return {
      ...activation,
      instructionsRoot: null,
      selection: {
        status: 'not-ready',
        recovery: 'use-matching-checkout',
        reason: 'repository-instructions-mismatch',
      },
    };
  }
  return routed;
}

/** The distribution routing of the session path, for every case the opt-in does not settle. */
function routeSessionSelection(
  options: ActivationOptions,
  sessionId: string,
  activation: ActivationResult,
): ActivationResult {
  let routing: DistributionRoutingResult;
  try {
    const inspect = options.inspectRouting ?? inspectDistributionRouting;
    routing = inspect({
      cwd: options.cwd,
      sessionId,
      ...(options.env === undefined ? {} : { env: options.env }),
      ...(options.homedir === undefined ? {} : { homedir: options.homedir }),
      ...(options.runGit === undefined ? {} : { runGit: options.runGit }),
    });
  } catch (error) {
    return {
      ...activation,
      instructionsRoot: null,
      selection: {
        status: 'not-ready',
        recovery: 'inspect',
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
  // `cause` is for `inspect` (#5550). Activation keeps its output unchanged,
  // so the report it embeds omits the cause (#5467 baseline).
  const { cause: _cause, ...report } = routing.report;
  if (report.session.id !== sessionId) {
    return {
      ...activation,
      instructionsRoot: null,
      selection: {
        status: 'not-ready',
        recovery: 'inspect',
        reason: 'selection-session-mismatch',
        report,
      },
    };
  }
  const routeReady =
    routing.route !== 'none' && routing.instructionsRoot !== null;
  if (!routeReady) {
    return {
      ...activation,
      instructionsRoot: null,
      selection: {
        status: 'not-ready',
        recovery: report.recovery,
        reason: report.verdict,
        report,
      },
    };
  }
  if (
    report.session.binding === 'bound' &&
    report.verdict === 'session-bound'
  ) {
    return {
      ...activation,
      instructionsRoot: routing.instructionsRoot,
      selection: {
        status: 'ready',
        recovery: 'none',
        report,
      },
    };
  }
  if (
    report.session.binding === 'unbound' &&
    ['coherent-candidate', 'pin-preserved'].includes(report.verdict)
  ) {
    // Send the agent to bind only when bind's own preconditions hold (#5549);
    // otherwise it would loop on bind's refusal. An absent field, as an
    // injected routing function may return, takes the final return below.
    if (routing.bindBlocker === null) {
      return {
        ...activation,
        instructionsRoot: null,
        selection: {
          status: 'binding-required',
          recovery: 'bind',
          report,
        },
      };
    }
    if (routing.bindBlocker === 'bind-needs-receipt-owned-current') {
      return {
        ...activation,
        instructionsRoot: null,
        selection: {
          status: 'not-ready',
          recovery: 'migrate',
          reason: routing.bindBlocker,
          report,
        },
      };
    }
    if (routing.bindBlocker === 'bind-needs-repository-identity') {
      return {
        ...activation,
        instructionsRoot: null,
        selection: {
          status: 'not-ready',
          recovery: 'none',
          reason: routing.bindBlocker,
          report,
        },
      };
    }
  }
  return {
    ...activation,
    instructionsRoot: null,
    selection: {
      status: 'not-ready',
      recovery: report.recovery,
      reason: report.verdict,
      report,
    },
  };
}

const ACTIVATION_FLAG_SPEC = {
  '--cwd': { type: 'string' },
  '--session-id': { type: 'string' },
  '--help': { type: 'boolean', short: 'h' },
} as const;

function printHelp(): void {
  process.stdout.write(`Usage:
  node scripts/idd-activation.mjs [--cwd <path>] [--session-id <id>]

Read-only gate for the user-global IDD entry text (#3821). Prints one JSON
object with activation and session-selection status. It makes no network
calls and writes nothing.

Options:
  --cwd <path>       directory to classify (default: the current directory)
  --session-id <id>  stable identifier supplied by the current harness
  -h, --help         show this help
`);
}

function runCli(): HelperCliResult {
  const { values, help } = parseCliArgs(
    process.argv.slice(2),
    ACTIVATION_FLAG_SPEC,
  );
  if (help) {
    printHelp();
    process.exit(0);
  }
  const cwdValue = values.cwd as string | undefined;
  if (cwdValue !== undefined && cwdValue.length === 0) {
    throw markCliUsageError(new Error('--cwd must not be empty'));
  }
  const sessionId = values['session-id'] as string | undefined;
  if (sessionId !== undefined && /[\r\n\0]/u.test(sessionId)) {
    throw markCliUsageError(
      new Error('--session-id must not contain a line break or NUL'),
    );
  }
  const result = computeActivationForSession({
    cwd: cwdValue ?? process.cwd(),
    ...(sessionId === undefined ? {} : { sessionId }),
  });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  return 0;
}

if (import.meta.main) {
  if (isHelperErrorEnvelopeEnabled()) {
    runHelperCli('idd-activation', runCli);
  } else {
    applyHelperCliOutcomeWhenDisabled(runCli());
  }
}
