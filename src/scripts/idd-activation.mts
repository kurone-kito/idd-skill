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
 * Step 1 of the repository instructions opt-in (#5467). The default branch's
 * repository configuration must resolve to `repository-local`, and its
 * instruction tree must match the checkout file for file, by object ID. Every
 * git call runs from the repository top level with `--no-lazy-fetch`, so a
 * blobless clone never fetches. Any failure is a no-opt-in answer.
 */
function defaultBranchOptsIn(runGit: GitTextRunner, topLevel: string): boolean {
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
    if (!/^refs\/remotes\/origin\/\S+$/u.test(ref)) return false;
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
    if (!/^[0-9a-f]{40,64}$/u.test(commit)) return false;
    const config: unknown = JSON.parse(
      runGit(
        ['--no-lazy-fetch', 'show', `${commit}:${DEFAULT_CONFIG_PATH}`],
        topLevel,
      ),
    );
    if (resolveInstructionsSource(config) !== 'repository-local') return false;
    const tracked = new Map<string, string>();
    // `-z` keeps each path raw: without it, Git quotes names that hold
    // non-ASCII bytes, quotes, or backslashes.
    const listing = runGit(
      [
        '--no-lazy-fetch',
        'ls-tree',
        '-r',
        '-z',
        commit,
        '--',
        INSTRUCTIONS_DIR,
      ],
      topLevel,
    );
    for (const entry of listing.split('\0')) {
      if (entry === '') continue;
      const match = /^(\d{6}) (\w+) ([0-9a-f]+)\t([\s\S]+)$/u.exec(entry);
      if (
        match === null ||
        match[2] !== 'blob' ||
        (match[1] !== '100644' && match[1] !== '100755')
      ) {
        return false;
      }
      tracked.set(match[4] as string, match[3] as string);
    }
    if (!tracked.has(INSTRUCTION_ENTRY)) return false;
    const checkout = walkRegularFiles(topLevel, INSTRUCTIONS_DIR);
    if (checkout === null || checkout.size !== tracked.size) return false;
    for (const [path, oid] of tracked) {
      if (!checkout.has(path)) return false;
      const actual = runGit(
        ['--no-lazy-fetch', 'hash-object', '--no-filters', '--', path],
        topLevel,
      ).trim();
      if (actual !== oid) return false;
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Both steps of the repository instructions opt-in (#5467): the default-branch
 * reads, and then the receipt status and policy diagnostic. Only a verified or
 * absent receipt, with no diagnostic and a resolved data root, satisfies the
 * opt-in. Every other outcome keeps today's output.
 */
function repositoryInstructionsOptIn(
  options: ActivationOptions,
  sessionId: string,
  topLevel: string,
): boolean {
  const runGit = options.runGit ?? defaultGitRunner;
  if (!defaultBranchOptsIn(runGit, topLevel)) return false;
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
    return false;
  }
  return (
    selection !== null &&
    selection.policyDiagnostic === null &&
    (selection.receiptStatus === 'verified' ||
      selection.receiptStatus === 'absent')
  );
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
  if (
    activation.reason === 'repository-instruction-files' &&
    activation.instructionsRoot !== null &&
    repositoryInstructionsOptIn(options, sessionId, activation.instructionsRoot)
  ) {
    return {
      ...activation,
      selection: {
        status: 'ready',
        recovery: 'none',
        reason: 'repository-instructions-opt-in',
      },
    };
  }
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
  const report = routing.report;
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
