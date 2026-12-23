// idd-generated-from: src/scripts/layered-policy.mts
//
// The scripts/layered-policy.mjs copy is generated from this .mts source by
// `pnpm run build`. Edit the .mts source, never the generated .mjs. See
// docs/typescript-sources.md.

import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { dirname, join, posix, resolve, win32 } from 'node:path';

/** Policy keys owned by repository policy rather than operator-global defaults. */
export const REPOSITORY_POLICY_FIELDS = Object.freeze({
  /** `helperRuntime` is read by the two advisory workflows, cleanup workflow, and pre-merge readiness. */
  helperRuntime:
    'idd-advisory-convergence.yml, idd-advisory-convergence-comment.yml, post-merge-cleanup.yml, pre-merge-readiness.mts',
  /** `trustedMarkerActors` is read by cleanup and trusted-marker consumers. */
  trustedMarkerActors:
    'post-merge-cleanup.yml, pre-merge-readiness.mts, external-check-waiver.mts, local-validation-evidence.mts, provider-outage-declaration.mts',
  /** `mergePolicy` controls which session may run the final merge. The F2.5 handoff files, the F3 merge file, and the `--resolve-merge-policy` mode read it. */
  mergePolicy:
    'idd-merge-handoff.instructions.md, idd-merge-handoff-lite.instructions.md, idd-merge.instructions.md, idd-effective-config.mts',
  /** `mergeGate` controls the trusted solo-CODEOWNER fallback in F3. */
  mergeGate: 'idd-merge-execute.mts',
  /** `dangerouslyAutoDecide` grants provisional-choice authority only from a trusted repository baseline. */
  dangerouslyAutoDecide: 'trusted repository decision-authority reader',
  /** `standingApprovals` grants approval authority, so only the repository policy may set it (roadmap #4883). */
  standingApprovals: 'standing-approval readers (roadmap #4883 children)',
  /** `autoDecide` grants per-class auto-decision authority, so only the repository policy may set it (roadmap #4955). */
  autoDecide: 'auto-decide class readers (roadmap #4955 children)',
  /** `instructionsSource` selects which instruction tree the repository reads, so only the repository policy may set it (roadmap #5464). */
  instructionsSource:
    'activation instruction-source resolver (roadmap #5464 children)',
  /** `advisoryConvergence` configures the convergence helper policy read. */
  advisoryConvergence: 'advisory-convergence.mts',
  /** `reviewPolicy` controls whether advisory convergence applies. */
  reviewPolicy: 'advisory-convergence.mts',
  /** `ciGate` controls trusted CI and waiver decisions in its listed readers. */
  ciGate:
    'pre-merge-readiness.mts, resume-route-selection.mts, ci-wait-state.mts, external-check-waiver.mts, local-validation-evidence.mts, provider-outage-declaration.mts',
  /** `advisoryWait` is consumed by readiness and trusted advisory diagnosis. */
  advisoryWait:
    'pre-merge-readiness.mts, rerun-advisory-convergence.mts, external-check-waiver.mts',
  /** `reviewWait` sets the quiet-window merge wait read by readiness and the wait helper (roadmap #5654). */
  reviewWait: 'advisory-wait-state.mts and pre-merge-readiness.mts',
  /** `advisoryBotLogins` is validated and consumed by trusted advisory diagnosis. */
  advisoryBotLogins: 'rerun-advisory-convergence.mts',
  /** `ciWait` controls trusted rerun behavior. */
  ciWait: 'rerun-advisory-convergence.mts',
  /** `developmentBranch` is read when readiness validates PR target branches. */
  developmentBranch: 'pre-merge-readiness.mts',
  /** `markerPrefix` binds generated marker parsing in readiness output. */
  markerPrefix: 'pre-merge-readiness.mts and protocol-helpers.mts',
  /** `claimTiming` supplies claim staleness to trusted readiness checks. */
  claimTiming: 'pre-merge-readiness.mts and rerun-advisory-convergence.mts',
  /** `forcedHandoff` determines trusted handoff authority and validation. */
  forcedHandoff: 'pre-merge-readiness.mts and external-check-waiver.mts',
  // The normalizer also reads these legacy aliases before falling back to
  // defaults, so keep them repository-owned whenever a local document exists.
  'forced-handoff': 'pre-merge-readiness.mts and external-check-waiver.mts',
  forcedHandoffMode: 'pre-merge-readiness.mts and external-check-waiver.mts',
  'forced-handoff-mode':
    'pre-merge-readiness.mts and external-check-waiver.mts',
  forcedHandoffAuthority:
    'pre-merge-readiness.mts and external-check-waiver.mts',
  'forced-handoff-authority':
    'pre-merge-readiness.mts and external-check-waiver.mts',
  /**
   * `issueAuthoring` supplies the authoring guard label used by readiness.
   * Its `adversarialReview` fragment is operator-owned and still inherits from
   * the user-global layer (see overlayGlobalLayer).
   */
  issueAuthoring: 'pre-merge-readiness.mts',
  /** `markerTrust` controls whether collaborator-authored markers are trusted. */
  markerTrust:
    'pre-merge-readiness.mts, external-check-waiver.mts, local-validation-evidence.mts, provider-outage-declaration.mts',
  markerTrustAllowCollaboratorMarkers:
    'pre-merge-readiness.mts, external-check-waiver.mts, local-validation-evidence.mts, provider-outage-declaration.mts',
  allowCollaboratorMarkers:
    'pre-merge-readiness.mts, external-check-waiver.mts, local-validation-evidence.mts, provider-outage-declaration.mts',
  /** `providerOutage` controls trusted outage declarations and targets. */
  providerOutage:
    'pre-merge-readiness.mts, external-check-waiver.mts, local-validation-evidence.mts, provider-outage-declaration.mts',
  /** `localValidationEvidence` configures the evidence freshness reported by readiness. */
  localValidationEvidence:
    'pre-merge-readiness.mts and local-validation-evidence.mts',
  /**
   * `localExec` is read by the local validation admission helper (roadmap
   * #4426) through the repository-only loader, never the layered merge (#4427).
   * A user-global `localExec` is dropped whenever a repository document exists,
   * and the user-global schema rejects the key outright.
   */
  localExec: 'local validation admission helper (roadmap #4426)',
});

/** These authority fields never inherit from user-global policy, even without a local file. */
const ALWAYS_REPOSITORY_LOCAL_POLICY_FIELDS = new Set([
  'dangerouslyAutoDecide',
  'standingApprovals',
  'autoDecide',
  'instructionsSource',
]);

/** Local delegate objects are validated as a whole by their consumers. */
const ATOMIC_REPOSITORY_LOCAL_POLICY_PATHS = new Set([
  'critiqueLoop.delegate',
  'critiqueLoop.telemetryHook',
  'issueAuthoring.adversarialReview.delegate',
]);

/** Keys a valid `issueAuthoring.adversarialReview` container may hold. */
const ADVERSARIAL_REVIEW_KEYS = new Set(['waitCeiling', 'delegate']);

export type PolicyLayerSource =
  | 'repository-local'
  | 'user-global-override'
  | 'user-global'
  | 'default';

export interface RepositoryIdentity {
  githubSlug: string | null;
  /** Whether the origin host is github.com, even if its slug is malformed. */
  hasGithubOrigin: boolean;
  mainWorktreeRoot: string;
}

export interface RepositoryPolicyDocument {
  exists: boolean;
  path?: string;
  config?: unknown;
  diagnostic?: string;
}

/** One repository-specific partial policy selected by a user-global file. */
export interface UserGlobalPolicyOverride {
  match: { repo: string } | { path: string };
  config: Partial<UserGlobalPolicyFields>;
}

/** Known policy fields accepted at the top level and inside an override. */
export interface UserGlobalPolicyFields {
  $schema?: unknown;
  iddVersion?: unknown;
  markerPrefix?: unknown;
  developmentBranch?: unknown;
  provider?: unknown;
  mergePolicy?: unknown;
  mergePolicyAck?: unknown;
  reviewPolicy?: unknown;
  threadResolutionPolicy?: unknown;
  authoringLanguage?: unknown;
  claimTiming?: unknown;
  trustedMarkerActors?: unknown;
  advisoryBotLogins?: unknown;
  workshop?: unknown;
  commands?: unknown;
  helperRuntime?: unknown;
  issueScope?: unknown;
  orphanFirstPolicy?: unknown;
  skipIssueAuthorApprovalGate?: unknown;
  critiqueLoopProfile?: unknown;
  mergeHandoffActor?: unknown;
  externalAdvisoryBot?: unknown;
  maintainerApprovalActorPolicy?: unknown;
  maintainerApprovalActors?: unknown;
  stallRecovery?: unknown;
  forcedHandoff?: unknown;
  'forced-handoff'?: unknown;
  forcedHandoffMode?: unknown;
  'forced-handoff-mode'?: unknown;
  forcedHandoffAuthority?: unknown;
  'forced-handoff-authority'?: unknown;
  markerTrust?: unknown;
  markerTrustAllowCollaboratorMarkers?: unknown;
  allowCollaboratorMarkers?: unknown;
  advisoryWait?: unknown;
  advisoryConvergence?: unknown;
  ciWait?: unknown;
  ciGate?: unknown;
  providerOutage?: unknown;
  localValidationEvidence?: unknown;
  providerHealth?: unknown;
  githubApi?: unknown;
  discover?: unknown;
  claim?: unknown;
  critiqueLoop?: unknown;
  reviewEscalation?: unknown;
  approvalSignals?: unknown;
  issueAuthoring?: unknown;
  autopilotSuitability?: unknown;
  worktreeGuard?: unknown;
  upstreamEscalation?: unknown;
  labels?: unknown;
  mergeGate?: unknown;
}

/** User-global policy document with optional repository-specific overrides. */
export interface UserGlobalPolicyDocument extends UserGlobalPolicyFields {
  overrides?: UserGlobalPolicyOverride[];
}

export interface LayeredPolicyResolution {
  config: Record<string, unknown>;
  sourceMap: Record<string, PolicyLayerSource>;
  selectedOverrideIndex: number | null;
  diagnostics: string[];
}

export interface ResolveLayeredPolicyInput {
  localDocument: RepositoryPolicyDocument;
  userGlobalConfig?: unknown;
  identity: RepositoryIdentity;
  defaults?: unknown;
  platform?: string;
}

export type GitTextRunner = (args: string[], cwd: string) => string;

/**
 * Whether the nearest existing ancestor of `path` is not a directory, or cannot
 * be inspected. The walk starts at the parent of `path` and calls `statSync`,
 * which follows symbolic links, at each ancestor: ENOENT continues upward, a
 * directory returns false, a non-directory returns true, and any other error
 * returns true. The walk returns false when no ancestor exists. A `true` result
 * means the path cannot be shown to be absent, so the name covers both the
 * regular-file case and the uninspectable case. A dangling ancestor link reads
 * as ENOENT and the walk continues upward. That is the accepted residual R1 in
 * roadmap #5402. Moved here from `idd-config.mts` so the layered reader can use
 * it without a cycle; `idd-config.mts` re-exports it.
 */
export function isPolicyPathBlockedByAncestor(path: string): boolean {
  let current = dirname(path);
  for (;;) {
    try {
      return !statSync(current).isDirectory();
    } catch (error) {
      if (!isEnoent(error)) return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

/** Read canonical policy first; use the legacy filename only after ENOENT. */
// audit:ignore-dead-export: public layered-policy API introduced by #3818 for downstream roadmap consumers
export function loadRepositoryPolicyDocument(
  repositoryRoot: string,
): RepositoryPolicyDocument {
  const root = resolve(repositoryRoot);
  const candidates = [
    join(root, '.github', 'idd', 'config.json'),
    join(root, 'idd-policy.json'),
  ];
  for (const [index, path] of candidates.entries()) {
    let text: string;
    try {
      text = readFileSync(path, 'utf8');
    } catch (error) {
      if (index === 0 && isEnoent(error)) {
        // #5448: Windows reports ENOENT for an entry below a regular `.github`,
        // where POSIX reports ENOTDIR. A blocked ancestor is therefore a
        // diagnostic on both platforms, never an absent policy, and the legacy
        // file is not read in its place. An absent `.github` falls through.
        if (!isPolicyPathBlockedByAncestor(path)) continue;
        return {
          exists: true,
          path,
          diagnostic: `cannot read repository policy ${path}: a non-directory or unreadable ancestor blocks the path`,
        };
      }
      if (index === 1 && isEnoent(error)) return { exists: false };
      return {
        exists: true,
        path,
        diagnostic: `cannot read repository policy ${path}: ${errorMessage(error)}`,
      };
    }
    try {
      const config: unknown = JSON.parse(text);
      if (!isPlainObject(config)) {
        return {
          exists: true,
          path,
          diagnostic: `repository policy ${path} must contain a JSON object`,
        };
      }
      return { exists: true, path, config };
    } catch (error) {
      return {
        exists: true,
        path,
        diagnostic: `cannot parse repository policy ${path}: ${errorMessage(error)}`,
      };
    }
  }
  return { exists: false };
}

/** Derive repository identity from Git using injectable cwd and command runner. */
// audit:ignore-dead-export: public layered-policy API introduced by #3818 for downstream roadmap consumers
export function deriveRepositoryIdentity(options: {
  cwd: string;
  runGit?: GitTextRunner;
}): RepositoryIdentity {
  const cwd = resolve(options.cwd);
  const runGit = options.runGit ?? defaultGitTextRunner;
  const remotes = runGit(['remote'], cwd)
    .split(/\r?\n/u)
    .map((remote) => remote.trim());
  const origin = remotes.includes('origin')
    ? runGit(['remote', 'get-url', 'origin'], cwd).trim()
    : '';
  const commonDir = runGit(
    ['rev-parse', '--path-format=absolute', '--git-common-dir'],
    cwd,
  ).trim();
  if (!commonDir) {
    throw new Error('git rev-parse returned an empty common directory');
  }
  return {
    githubSlug: parseGithubOriginSlug(origin),
    hasGithubOrigin: isGithubDotComOrigin(origin),
    mainWorktreeRoot: repositoryRootFromCommonDir(commonDir),
  };
}

/** Resolve local, selected override, global, then default values by leaf. */
// audit:ignore-dead-export: public layered-policy API introduced by #3818 for downstream roadmap consumers
export function resolveLayeredPolicy(
  input: ResolveLayeredPolicyInput,
): LayeredPolicyResolution {
  const diagnostics: string[] = [];
  const sourceMap: Record<string, PolicyLayerSource> = {};
  const local =
    input.localDocument.exists && isPlainObject(input.localDocument.config)
      ? input.localDocument.config
      : {};
  const global = isPlainObject(input.userGlobalConfig)
    ? input.userGlobalConfig
    : {};
  if (input.localDocument.diagnostic)
    diagnostics.push(input.localDocument.diagnostic);
  if (
    input.userGlobalConfig !== undefined &&
    !isPlainObject(input.userGlobalConfig)
  ) {
    diagnostics.push('user-global policy must contain a JSON object');
  }

  const selected = selectOverride(
    global.overrides,
    input.identity,
    input.platform ?? process.platform,
  );
  diagnostics.push(...selected.diagnostics);

  let config: unknown = overlayPolicyLayer(
    {},
    input.defaults,
    'default',
    '',
    sourceMap,
  );
  config = overlayGlobalLayer(
    config,
    withoutOverrides(global),
    'user-global',
    input.localDocument.exists,
    sourceMap,
  );
  config = overlayGlobalLayer(
    config,
    selected.config ?? {},
    'user-global-override',
    input.localDocument.exists,
    sourceMap,
  );
  config = overlayPolicyLayer(config, local, 'repository-local', '', sourceMap);

  return {
    config: isPlainObject(config) ? config : {},
    sourceMap,
    selectedOverrideIndex: selected.index,
    diagnostics,
  };
}

function overlayGlobalLayer(
  base: unknown,
  layer: Record<string, unknown>,
  source: 'user-global' | 'user-global-override',
  localExists: boolean,
  sourceMap: Record<string, PolicyLayerSource>,
): unknown {
  const filtered = Object.fromEntries(
    Object.entries(layer).flatMap(([key, value]) => {
      if (ALWAYS_REPOSITORY_LOCAL_POLICY_FIELDS.has(key)) return [];
      if (!localExists || !Object.hasOwn(REPOSITORY_POLICY_FIELDS, key))
        return [[key, value]];
      // A local document owns the repository children of `issueAuthoring`, but
      // the adversarial-review fragment stays inheritable from the global layer.
      if (
        key === 'issueAuthoring' &&
        isPlainObject(value) &&
        Object.hasOwn(value, 'adversarialReview')
      )
        return [[key, { adversarialReview: value.adversarialReview }]];
      return [];
    }),
  );
  return overlayPolicyLayer(base, filtered, source, '', sourceMap);
}

function overlayPolicyLayer(
  base: unknown,
  incoming: unknown,
  source: PolicyLayerSource,
  path: string,
  sourceMap: Record<string, PolicyLayerSource>,
): unknown {
  if (!isPlainObject(incoming)) return cloneJsonValue(base);
  if (!isPlainObject(base)) {
    clearSourcePath(sourceMap, path);
    const copy = cloneJsonValue(incoming) as Record<string, unknown>;
    markLeafSources(copy, source, path, sourceMap);
    return copy;
  }

  const merged: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(incoming)) {
    const childPath = joinPolicyPath(path, key);
    const baseValue = Object.hasOwn(base, key) ? base[key] : undefined;
    if (
      isPlainObject(value) &&
      isPlainObject(baseValue) &&
      !(
        source === 'repository-local' &&
        (ATOMIC_REPOSITORY_LOCAL_POLICY_PATHS.has(childPath) ||
          (childPath === 'issueAuthoring.adversarialReview' &&
            hasUnknownKeys(value, ADVERSARIAL_REVIEW_KEYS)))
      )
    ) {
      const mergedChild = overlayPolicyLayer(
        baseValue,
        value,
        source,
        childPath,
        sourceMap,
      );
      defineOwn(merged, key, mergedChild);
      if (isPlainObject(mergedChild) && Object.keys(mergedChild).length === 0) {
        defineOwn(sourceMap, childPath, source);
      } else {
        delete sourceMap[childPath];
      }
    } else {
      clearSourcePath(sourceMap, childPath);
      defineOwn(merged, key, cloneJsonValue(value));
      markLeafSources(value, source, childPath, sourceMap);
    }
  }
  return merged;
}

function markLeafSources(
  value: unknown,
  source: PolicyLayerSource,
  path: string,
  sourceMap: Record<string, PolicyLayerSource>,
): void {
  if (isPlainObject(value) && Object.keys(value).length > 0) {
    for (const [key, child] of Object.entries(value)) {
      markLeafSources(child, source, joinPolicyPath(path, key), sourceMap);
    }
  } else if (path) {
    defineOwn(sourceMap, path, source);
  }
}

/** Escape literal path separators inside a policy key before joining segments. */
function joinPolicyPath(parent: string, key: string): string {
  const segment = key.replace(/\\/gu, '\\\\').replace(/\./gu, '\\.');
  return parent ? `${parent}.${segment}` : segment;
}

function clearSourcePath(
  sourceMap: Record<string, PolicyLayerSource>,
  path: string,
): void {
  for (const key of Object.keys(sourceMap)) {
    if (key === path || (path && key.startsWith(`${path}.`)))
      delete sourceMap[key];
  }
}

function selectOverride(
  rawOverrides: unknown,
  identity: RepositoryIdentity,
  platform: string,
): {
  config?: Record<string, unknown>;
  index: number | null;
  diagnostics: string[];
} {
  if (rawOverrides === undefined) return { index: null, diagnostics: [] };
  if (!Array.isArray(rawOverrides)) {
    return {
      index: null,
      diagnostics: ['user-global overrides must be an array'],
    };
  }

  const diagnostics: string[] = [];
  const matches: Array<{
    index: number;
    rank: number;
    config: Record<string, unknown>;
  }> = [];
  rawOverrides.forEach((value, index) => {
    if (!isPlainObject(value) || !isPlainObject(value.match)) {
      diagnostics.push(
        `ignored malformed user-global override at index ${index}`,
      );
      return;
    }
    const hasRepo = Object.hasOwn(value.match, 'repo');
    const hasPath = Object.hasOwn(value.match, 'path');
    if (hasRepo === hasPath || !isPlainObject(value.config)) {
      diagnostics.push(
        `ignored malformed user-global override at index ${index}`,
      );
      return;
    }
    if (hasRepo && !isValidRepoOverride(value.match.repo)) {
      diagnostics.push(
        `ignored invalid user-global override at index ${index}: match.repo must be an owner/repo slug`,
      );
      return;
    }
    if (hasPath && !isValidPathOverride(value.match.path)) {
      diagnostics.push(
        `ignored invalid user-global override at index ${index}: match.path must contain only safe relative segments`,
      );
      return;
    }

    let rank = -1;
    if (
      hasRepo &&
      identity.githubSlug &&
      typeof value.match.repo === 'string'
    ) {
      if (
        value.match.repo.trim().toLowerCase() ===
        identity.githubSlug.toLowerCase()
      ) {
        rank = 1_000_000;
      }
    } else if (
      hasPath &&
      !identity.hasGithubOrigin &&
      typeof value.match.path === 'string'
    ) {
      const rootSegments = pathSegments(identity.mainWorktreeRoot, platform);
      const suffixSegments = pathSegments(value.match.path, platform);
      if (
        rootSegments &&
        suffixSegments &&
        suffixSegments.length <= rootSegments.length &&
        suffixSegments.every(
          (segment, offset) =>
            segment ===
            rootSegments[rootSegments.length - suffixSegments.length + offset],
        )
      ) {
        rank = suffixSegments.length;
      }
    }
    if (rank >= 0) matches.push({ index, rank, config: value.config });
  });

  if (matches.length === 0) return { index: null, diagnostics };
  const highestRank = Math.max(...matches.map((candidate) => candidate.rank));
  const winners = matches.filter((candidate) => candidate.rank === highestRank);
  if (winners.length > 1) {
    diagnostics.push(
      `conflicting user-global overrides at indexes ${winners.map((winner) => winner.index).join(', ')}`,
    );
    return { index: null, diagnostics };
  }
  const winner = winners[0];
  if (!winner) return { index: null, diagnostics };
  return { config: winner.config, index: winner.index, diagnostics };
}

function pathSegments(value: string, platform: string): string[] | null {
  const normalized = value.replace(/[\\/]+/gu, '/').replace(/\/+$/u, '');
  const segments = normalized.split('/').filter(Boolean);
  if (
    segments.length === 0 ||
    segments.some((part) => part === '.' || part === '..')
  ) {
    return null;
  }
  return platform === 'win32'
    ? segments.map((part) => part.toLowerCase())
    : segments;
}

function isValidRepoOverride(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u.test(value) &&
    !value.split('/').some((part) => part === '.' || part === '..')
  );
}

function isValidPathOverride(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value
      .split(/[\\/]/u)
      .every(
        (segment) => segment.length > 0 && segment !== '.' && segment !== '..',
      )
  );
}

function withoutOverrides(
  config: Record<string, unknown>,
): Record<string, unknown> {
  const result = { ...config };
  delete result.overrides;
  return result;
}

function parseGithubOriginSlug(remote: string): string | null {
  if (!remote) return null;
  let hostname = '';
  let repositoryPath = '';
  if (/^https:\/\//iu.test(remote) || /^ssh:\/\//iu.test(remote)) {
    try {
      const url = new URL(remote);
      const authority = /^[a-z]+:\/\/([^/?#]+)/iu.exec(remote)?.[1] ?? '';
      const invalidCredentials =
        url.password ||
        (url.protocol === 'https:' && url.username) ||
        (url.protocol === 'ssh:' &&
          url.username &&
          url.username.toLowerCase() !== 'git');
      if (
        (url.protocol !== 'https:' && url.protocol !== 'ssh:') ||
        url.hostname.toLowerCase() !== 'github.com' ||
        invalidCredentials ||
        authority.includes(':') ||
        url.port ||
        url.search ||
        url.hash
      )
        return null;
      hostname = url.hostname;
      repositoryPath = url.pathname.replace(/^\//u, '');
    } catch {
      return null;
    }
  } else {
    const scp = /^(?:[^@/:]+@)?([^/:]+):(.+)$/u.exec(remote);
    if (!scp) return null;
    const [, scpHostname, scpPath] = scp;
    if (!scpHostname || !scpPath) return null;
    hostname = scpHostname;
    repositoryPath = scpPath;
  }
  if (hostname.toLowerCase() !== 'github.com' || repositoryPath.includes('%'))
    return null;
  const path = repositoryPath.replace(/\/+$/u, '').replace(/\.git$/iu, '');
  const parts = path.split('/');
  if (
    parts.length !== 2 ||
    parts.some(
      (part) =>
        !/^[A-Za-z0-9_.-]+$/u.test(part) || part === '.' || part === '..',
    )
  ) {
    return null;
  }
  return `${parts[0]}/${parts[1]}`.toLowerCase();
}

function isGithubDotComOrigin(remote: string): boolean {
  if (!remote) return false;
  const urlLikeAuthority = /^[a-z][a-z\d+.-]*:\/*([^/?#]*)/iu.exec(remote)?.[1];
  if (urlLikeAuthority !== undefined) {
    const hostPort = urlLikeAuthority.slice(
      urlLikeAuthority.lastIndexOf('@') + 1,
    );
    const hostname = hostPort.startsWith('[')
      ? hostPort.slice(1, hostPort.indexOf(']'))
      : hostPort.split(':', 1)[0];
    if (hostname?.trim().toLowerCase() === 'github.com') return true;
  }
  const scp = /^(?:[^@/:]+@)?([^/:]+):/u.exec(remote);
  return scp?.[1]?.trim().toLowerCase() === 'github.com';
}

function repositoryRootFromCommonDir(commonDir: string): string {
  const value = commonDir.trim();
  const isWindowsPath = /^[A-Za-z]:[\\/]/u.test(value) || /^\\\\/u.test(value);
  const pathApi = isWindowsPath ? win32 : posix;
  if (!pathApi.isAbsolute(value))
    throw new Error(`git common directory is not absolute: ${commonDir}`);
  const normalized = pathApi.normalize(value);
  const leaf = pathApi.basename(normalized);
  let root = normalized;
  if (leaf === '.git') root = pathApi.dirname(normalized);
  else if (leaf.toLowerCase().endsWith('.git'))
    root = normalized.slice(0, -'.git'.length);
  if (!root || root === '.')
    throw new Error(
      `cannot derive repository root from git common directory: ${commonDir}`,
    );
  return pathApi.normalize(root);
}

function defaultGitTextRunner(args: string[], cwd: string): string {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

function cloneJsonValue<T>(value: T): T {
  if (Array.isArray(value))
    return value.map((item) => cloneJsonValue(item)) as T;
  if (isPlainObject(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, child]) => [key, cloneJsonValue(child)]),
    ) as T;
  }
  return value;
}

function defineOwn<T>(target: Record<string, T>, key: string, value: T): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEnoent(error: unknown): boolean {
  return (
    typeof error === 'object' &&
    error !== null &&
    (error as NodeJS.ErrnoException).code === 'ENOENT'
  );
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function hasUnknownKeys(value: object, known: ReadonlySet<string>): boolean {
  return Object.keys(value).some((key) => !known.has(key));
}
