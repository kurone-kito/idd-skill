// idd-generated-from: src/scripts/idd-config.mts
//
// The scripts/idd-config.mjs copy is generated from the .mts source named
// above by `pnpm run build`. Edit the .mts source, never the generated
// .mjs. See docs/typescript-sources.md.
//
// Shared `.github/idd/config.json` loader, extracted from 7 per-helper
// copies of a `readFileSync + JSON.parse`, null-on-any-error wrapper (see
// #1208).
//
// No memoization: an earlier revision of this module cached the parsed
// result per resolved config path, but `idd-merge-execute.mts` calls
// `collectPreMergeReadiness` (which reads this config) twice in the same
// process — once for the initial gate, once to deliberately re-validate
// "immediately before merging" and fail closed on drift (see that file's
// `runMergeExecute` doc comment). A memoized second read would silently
// reuse the first call's config even if `.github/idd/config.json` changed
// (e.g. a trusted-marker-actor login revoked) between the two calls,
// defeating exactly the drift this re-validation exists to catch. Every
// production call site reads this file at most once per process anyway,
// so memoization had no real payoff to justify that risk.
//
// `loadIddConfig()` below only covers the default, current-working-directory
// case (#1208's
// original scope). #1721 adds `loadPolicyConfig()` beside it for the nine
// helpers that also accept an explicit `--policy`/`--config` path, with
// stricter failure semantics (see that function's doc comment).
// `loadIddConfig()`'s own null-on-any-error contract is deliberately left
// unchanged here: it has 11 existing callers that already rely on "missing,
// unreadable, or malformed config all collapse to null", and widening its
// blast radius to match `loadPolicyConfig()`'s stricter rules is a separate,
// wider-review change #1721 does not attempt. A later session may pick that
// residual up knowingly.
import { lstatSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { resolveBundleRoot } from './bundle-root.mjs';
import {
  GH_TEXT_LOOP_TIMEOUT_OPTIONS,
  ghText,
  readGithubRepoDefaultBranch,
} from './gh-exec.mjs';
import { deriveGhHttpStatus } from './gh-http-status.mjs';
import {
  deriveRepositoryIdentity,
  resolveLayeredPolicy,
} from './layered-policy.mjs';
import {
  AUTO_DECIDE_CLASSES,
  inspectAutoDecide,
  inspectCritiqueLoopDelegateLayer,
  inspectCritiqueLoopTelemetryHookLayer,
  inspectIssueAuthoringDelegateLayer,
  normalizePolicyConfig,
  resolveEffectiveCritiqueLoopDelegate,
  resolveEffectiveCritiqueLoopTelemetryHook,
  resolveEffectiveIssueAuthoringDelegate,
} from './policy-helpers.mjs';
import {
  checkSchemaKeywords,
  loadJson,
  validate,
} from './validate-schemas.mjs';

export {
  deriveRepositoryIdentity,
  loadRepositoryPolicyDocument,
  REPOSITORY_POLICY_FIELDS,
  resolveLayeredPolicy,
} from './layered-policy.mjs';
/**
 * Read the effective local policy for the current working directory through
 * the layered resolver (#3820): `.github/idd/config.json` over the selected
 * user-global override over the user-global base. The result is `null` when
 * no tier exists at all, so a repository with no file and no user-global file
 * still reads as "no policy configured". It is also `null` whenever the
 * repository file is present but unreadable, malformed, or not a JSON object,
 * so a broken repository file never falls back to the user-global layers.
 * Always re-reads the files; see the module header for why this does not
 * memoize.
 */
export function loadIddConfig() {
  const loaded = loadLayeredLocalPolicy();
  // A present but unreadable or malformed repository file still collapses to
  // null, as it always has. The user-global layers never mask that failure.
  if (loaded.local.diagnostic !== undefined) return null;
  return loaded.config;
}
/** The repository policy file at the canonical path, with no legacy fallback. */
function readCanonicalRepositoryPolicy(cwd) {
  const path = join(cwd, DEFAULT_POLICY_CONFIG_PATH);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    // A dangling symlink also reads as ENOENT, so the entry itself decides
    // whether the file is absent. A present entry that cannot be read is an
    // existing document with a diagnostic, which fails closed.
    if (isEnoentError(error) && !policyEntryPresent(path)) {
      return { exists: false, path };
    }
    return {
      exists: true,
      path,
      diagnostic: `cannot read repository policy ${path}: ${errorText(error)}`,
    };
  }
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    return {
      exists: true,
      path,
      diagnostic: `cannot parse repository policy ${path}: ${errorText(error)}`,
    };
  }
  if (!isPlainObject(parsed)) {
    // Worded like `loadPolicyConfig`'s own top-level check, which callers and
    // tests match; the caller prefixes the path when it throws.
    return {
      exists: true,
      path,
      diagnostic: `expected a JSON object at the top level, got ${describeJsonValueKind(parsed)}`,
    };
  }
  return { exists: true, path, config: parsed };
}
function errorText(error) {
  return error instanceof Error ? error.message : String(error);
}
/**
 * Whether a repository policy entry might exist, for the presence checks only
 * (the canonical file and the legacy file). `true` means the entry is present
 * or cannot be shown to be absent, so user-global repository fields stay
 * blocked. `lstat` does not follow a symlink, so a dangling link still counts as
 * present. When `lstat` reports ENOENT, the entry is absent only if no ancestor
 * blocks it. Windows reports ENOENT for an entry below a regular file, and POSIX
 * reports ENOTDIR (see `isPolicyPathBlockedByAncestor`). Any other failure also
 * counts as present. That is the fail-closed direction: the operator's global
 * value must not win over a repository whose own policy cannot be read.
 */
export function policyEntryPresent(path) {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if (!isEnoentError(error)) return true;
    return isPolicyPathBlockedByAncestor(path);
  }
}
/**
 * Whether the nearest existing ancestor of `path` is not a directory, or cannot
 * be inspected. The walk starts at the parent of `path` and calls `statSync`,
 * which follows symbolic links, at each ancestor: ENOENT continues upward, a
 * directory returns false, a non-directory returns true, and any other error
 * returns true. The walk returns false when no ancestor exists. A `true` result
 * means the path cannot be shown to be absent, so the name covers both the
 * regular-file case and the uninspectable case. A dangling ancestor link reads
 * as ENOENT and the walk continues upward. That is the accepted residual R1 in
 * roadmap #5402.
 */
export function isPolicyPathBlockedByAncestor(path) {
  let current = dirname(path);
  for (;;) {
    try {
      return !statSync(current).isDirectory();
    } catch (error) {
      if (!isEnoentError(error)) return true;
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}
/**
 * Repository identity for override matching. Git is consulted only when a
 * user-global file actually carries overrides. An identity that cannot be read
 * fails closed: it is reported as having a GitHub origin with no slug, so no
 * repository override matches, and no path override matches either. A path
 * override therefore applies only to a readable repository that has no GitHub
 * origin, never to a checkout whose origin could not be determined.
 */
function deriveIdentityOrFallback(cwd) {
  try {
    return deriveRepositoryIdentity({ cwd });
  } catch {
    return { githubSlug: null, hasGithubOrigin: true, mainWorktreeRoot: cwd };
  }
}
/**
 * Read the effective local policy through the layered resolver (#3820).
 *
 * Tier 1 is the repository's canonical policy file. Tiers 2 and 3 are the
 * user-global override selected by identity and the user-global base. Under
 * `GITHUB_ACTIONS=true` tiers 2 and 3 are never read, so a CI helper sees the
 * repository file alone, the same rule the critique-delegate CLI applies to
 * its own fragment.
 *
 * The legacy `idd-policy.json` is never read as policy. Its presence alone
 * counts as a repository file for one purpose: it stops user-global
 * repository-owned fields from applying, the same as a canonical file would.
 * Without that, a repository that still has only the legacy file would inherit
 * the operator's `trustedMarkerActors` and similar fields.
 */
export function loadLayeredLocalPolicy(options = {}) {
  const cwd = resolve(options.cwd ?? process.cwd());
  const env = options.env ?? process.env;
  const local = readCanonicalRepositoryPolicy(cwd);
  const legacyPath = join(cwd, LEGACY_POLICY_FILENAME);
  const legacyBlocksGlobal = !local.exists && policyEntryPresent(legacyPath);
  const userGlobal =
    env.GITHUB_ACTIONS === 'true' || options.noUserGlobal === true
      ? undefined
      : loadUserGlobalPolicyDocument({ env, homedir: options.homedir });
  const globalConfig =
    userGlobal?.status === 'present' && isPlainObject(userGlobal.config)
      ? userGlobal.config
      : undefined;
  const identity =
    globalConfig !== undefined && Array.isArray(globalConfig.overrides)
      ? deriveIdentityOrFallback(cwd)
      : { githubSlug: null, hasGithubOrigin: false, mainWorktreeRoot: cwd };
  const resolution = resolveLayeredPolicy({
    localDocument: legacyBlocksGlobal
      ? { exists: true, path: legacyPath }
      : local,
    userGlobalConfig: globalConfig,
    identity,
    defaults: options.defaults,
  });
  return {
    local,
    // With no file at any tier the gates see `null`, as before. A diagnostic
    // that asked for defaults gets the defaults, so it can name their source.
    config:
      local.exists ||
      globalConfig !== undefined ||
      options.defaults !== undefined
        ? resolution.config
        : null,
    // Derived from the leaves, not from file presence: a user-global file whose
    // only fields are repository-owned, filtered out by a repository file, did
    // not contribute to the config.
    userGlobalContributed: Object.values(resolution.sourceMap).some(
      (source) => source === 'user-global' || source === 'user-global-override',
    ),
    sourceMap: resolution.sourceMap,
    selectedOverrideIndex: resolution.selectedOverrideIndex,
    diagnostics: resolution.diagnostics,
  };
}
/**
 * Resolve the opt-in `upstreamEscalation.enabled` toggle from an
 * already-loaded config object -- e.g. {@link loadIddConfig}'s return
 * value directly, or {@link loadPolicyConfig}'s `.config` field (typed
 * `unknown`). Accepts `unknown` rather than `IddConfig` so a caller
 * with the latter, untyped shape never needs an unsafe cast just to
 * read this one field. Absent, `null`, or any non-`true` value
 * resolves to `false` -- the same absent/false-is-disabled shape
 * `worktreeGuard.enabled` uses at its own read site
 * (`idd-doctor.mts`'s `readWorktreeGuardEnabled`).
 */
export function isUpstreamEscalationEnabled(config) {
  return config?.upstreamEscalation?.enabled === true;
}
/** Default `.github/idd/config.json` path, relative to the process cwd. */
export const DEFAULT_POLICY_CONFIG_PATH = '.github/idd/config.json';
/** The legacy repository policy filename, read only as a presence signal (#3820). */
export const LEGACY_POLICY_FILENAME = 'idd-policy.json';
/**
 * Build the `gh api` argv that reads `.github/idd/config.json` for
 * `owner/repo` **at `ref`** via the Contents API, narrowed to `.content`
 * (base64). `--method GET` is required alongside the `-f ref=...` field:
 * `gh api` defaults to POST as soon as any `-f` value is present, and the
 * Contents API only accepts GET -- an unqualified `-f ref=...` here 404s on
 * every call (confirmed empirically), which {@link loadTrustedIddConfig}'s
 * own catch block would otherwise silently treat as "config genuinely
 * absent, use defaults" instead of surfacing the real problem.
 */
export function buildIddConfigContentsArgs(owner, repo, ref) {
  return [
    'api',
    `repos/${owner}/${repo}/contents/.github/idd/config.json`,
    '--method',
    'GET',
    '-f',
    `ref=${ref}`,
    '--jq',
    '.content',
  ];
}
/** Build Contents API arguments for the policy schema at a trusted ref. */
export function buildPolicySchemaContentsArgs(owner, repo, ref) {
  return [
    'api',
    `repos/${owner}/${repo}/contents/schemas/policy.schema.json`,
    '--method',
    'GET',
    '-f',
    `ref=${ref}`,
    '--jq',
    '.content',
  ];
}
function readBundleRepositorySlug() {
  try {
    const manifest = loadJson('package.json');
    if (!isPlainObject(manifest)) return null;
    const repository = manifest.repository;
    const url =
      typeof repository === 'string'
        ? repository
        : isPlainObject(repository) && typeof repository.url === 'string'
          ? repository.url
          : '';
    const match =
      url.match(/^github:([^/?#]+\/[^/?#]+)(?:[?#].*)?$/i) ??
      url.match(/github\.com[:/]([^/?#]+\/[^/?#]+)/i);
    const slug = match?.[1]?.replace(/\.git$/i, '').toLowerCase();
    return slug && /^[^/]+\/[^/]+$/.test(slug) ? slug : null;
  } catch {
    return null;
  }
}
export function bundleRootIsGitCheckout(
  bundleRoot = resolveBundleRoot(import.meta.dirname),
  hasGitMetadata = (directory) => {
    lstatSync(join(directory, '.git'));
    return true;
  },
) {
  // Package-manager installs live below node_modules even when their target
  // repository has a .git ancestor. A workspace-linked source package resolves
  // to its real checkout path instead and must keep the trusted-ref boundary.
  if (bundleRoot.split(/[\\/]/u).includes('node_modules')) return false;
  let directory = bundleRoot;
  while (true) {
    try {
      if (hasGitMetadata(directory)) return true;
    } catch (error) {
      if (!isEnoentError(error)) return true;
    }
    const parent = dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}
/**
 * Read the policy schema from the repository's trusted ref when it exists.
 * Installed-package adopters do not copy the schema into their repository, so
 * a 404 may use the helper bundle's schema only when its package metadata
 * names a different repository and the bundle is an installed package rather
 * than a checked-out source or vendored tree. Same-repository, checked-out,
 * and unknown bundles stay fail-closed, preserving the trusted-ref boundary.
 * Other read failures also stay errors rather than being mistaken for a
 * missing adopter schema.
 */
export function fetchEncodedPolicySchemaAtTrustedRef(
  owner,
  repo,
  ref,
  fetchRemoteSchema = (args) => ghText(args, GH_TEXT_LOOP_TIMEOUT_OPTIONS),
  loadBundledSchema = () => loadJson('schemas/policy.schema.json'),
  readBundledRepository = readBundleRepositorySlug,
  isCheckedOutBundle = bundleRootIsGitCheckout,
) {
  try {
    return fetchRemoteSchema(buildPolicySchemaContentsArgs(owner, repo, ref));
  } catch (error) {
    if (deriveGhHttpStatus(error) !== 404) throw error;
    const bundleRepository = readBundledRepository();
    if (
      isCheckedOutBundle() ||
      bundleRepository === null ||
      bundleRepository.toLowerCase() === `${owner}/${repo}`.toLowerCase()
    ) {
      throw error;
    }
    const schema = loadBundledSchema();
    if (!isPlainObject(schema)) {
      throw new Error(
        'bundled schemas/policy.schema.json is not a JSON object',
      );
    }
    return Buffer.from(JSON.stringify(schema), 'utf8').toString('base64');
  }
}
/**
 * Fetch and parse `.github/idd/config.json` for `owner/repo` **at a trusted
 * `ref`** -- a repository's default branch, or a PR's base branch -- via
 * the Contents API, instead of a local worktree read. Generalized from
 * `rerun-advisory-convergence.mts`'s original `loadRemoteIddConfig` (#1434)
 * so every caller that needs this trust boundary (that file's bot-identity
 * diagnosis, and `pre-merge-readiness.mts`'s policy-gate resolution, #2373)
 * shares one fetch-and-classify implementation instead of near-identical
 * copies.
 *
 * `ref` must be a value the PR under evaluation cannot itself steer --
 * never a PR's own `headSha`, never a local working-tree read. A PR that
 * could edit the ref this function reads from could edit its own
 * `.github/idd/config.json` to disguise a bot-triggered run as non-bot, loosen
 * `ciWait.rerunPolicy`, widen `trustedMarkerActors`, or otherwise weaken any
 * policy-driven gate that resolves through this function.
 *
 * Returns `null` -- falls back to the same documented defaults
 * {@link loadIddConfig} does for a missing local file -- **only** on a
 * confirmed 404 (`ref` genuinely has no config committed). Any other
 * failure -- a permission error, a transient Contents API failure, or
 * malformed content -- means this function cannot confirm whether `ref`
 * configures a non-default policy, so silently substituting defaults could
 * misclassify what the trusted ref actually governs. That ambiguity throws
 * instead of guessing, rather than proceeding on unconfirmed policy.
 *
 * `fetchEncodedConfig` is injectable (default: a real `gh api` call via
 * {@link ghText}) so a caller like `collectPreMergeReadiness` can pass a
 * fake in tests without spawning a `gh` process, mirroring
 * `idd-merge-execute.mts`'s `resolveRemoteSoloCodeownerAdminFallbackMode`.
 *
 * **Verified 2026-09-08 (#2716)**: GitHub's Contents API does NOT mask a
 * permission denial as a 404 for this endpoint. A disposable private repo
 * (`kurone-kito/idd-skill-issue-2716-contents-api-probe`, intentionally
 * retained) ran a GitHub Actions workflow declaring `permissions: {
 * contents: none }` at the job level and read an existing file at a valid
 * ref via the workflow's own ephemeral `GITHUB_TOKEN`. Observed response:
 * `403` with `{"message": "Resource not accessible by integration"}` --
 * a genuine, unambiguous permission denial, distinguishable from a real
 * 404. The `deriveGhHttpStatus(error) === 404` guard in the function body
 * below correctly evaluates false for a 403, so this case falls through
 * to the throw branch instead of being misclassified as absence. See
 * `docs/idd-helper-scripts.md` for the full test methodology.
 */
export function loadTrustedIddConfig(
  owner,
  repo,
  ref,
  fetchEncodedConfig = (fetchOwner, fetchRepo, fetchRef) =>
    ghText(
      buildIddConfigContentsArgs(fetchOwner, fetchRepo, fetchRef),
      GH_TEXT_LOOP_TIMEOUT_OPTIONS,
    ),
  probeLegacyPolicy = probeLegacyPolicyAtRef,
  options = {},
) {
  try {
    const encoded = fetchEncodedConfig(owner, repo, ref);
    const decoded = Buffer.from(encoded.replace(/\n/g, ''), 'base64').toString(
      'utf8',
    );
    const parsed = JSON.parse(decoded);
    // A syntactically-valid top-level scalar/array/`null` (`JSON.parse('null')`
    // succeeds) would otherwise masquerade as this function's own "absent"
    // sentinel -- the same fail-open gap #1776 fixed for loadPolicyConfig's
    // local-file read, reopened here via a trusted-ref fetch instead.
    if (!isPlainObject(parsed)) {
      throw new Error(
        `expected a JSON object at the top level, got ${describeJsonValueKind(parsed)}`,
      );
    }
    return parsed;
  } catch (error) {
    if (deriveGhHttpStatus(error) === 404) {
      // A confirmed-absent file falls back to the user-global layers, except
      // where the caller opts out. The forced-handoff preflight opts out: a
      // human-gated handoff authority must come from the repository alone.
      return options.userGlobalFallback === false
        ? null
        : trustedUserGlobalFallback(owner, repo, ref, probeLegacyPolicy);
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `cannot confirm .github/idd/config.json for ${owner}/${repo}@${ref}: this trusted-ref read requires the file to be readable or genuinely absent (404) at this ref, not merely unreadable -- ${message}`,
    );
  }
}
/**
 * Build the `gh api` argv that probes the legacy `idd-policy.json` for
 * `owner/repo` at `ref`. Only the status matters: a 404 confirms the file is
 * absent, and a success confirms it is present.
 */
export function buildLegacyPolicyProbeArgs(owner, repo, ref) {
  return [
    'api',
    `repos/${owner}/${repo}/contents/idd-policy.json`,
    '--method',
    'GET',
    '-f',
    `ref=${ref}`,
    '--jq',
    '.content',
  ];
}
function probeLegacyPolicyAtRef(owner, repo, ref) {
  ghText(
    buildLegacyPolicyProbeArgs(owner, repo, ref),
    GH_TEXT_LOOP_TIMEOUT_OPTIONS,
  );
}
/**
 * #3820: tiers 2 and 3 for a trusted read. Reached only when the base file is
 * confirmed absent (HTTP 404) at the trusted ref, and the legacy
 * `idd-policy.json` is also confirmed absent. A present legacy file, or a
 * probe that is not a clean 404, keeps the null or throw contract.
 *
 * The user-global file is consulted only when it exists, so a machine with
 * none makes no legacy probe. Under `GITHUB_ACTIONS=true` tiers 2 and 3 are
 * never read. The trusted read never touches the working tree, and its
 * identity is the repository slug alone, so a path-based override cannot match.
 */
function trustedUserGlobalFallback(owner, repo, ref, probeLegacyPolicy) {
  if (process.env.GITHUB_ACTIONS === 'true') return null;
  const global = loadUserGlobalPolicyDocument();
  if (global.status !== 'present' || !isPlainObject(global.config)) return null;
  try {
    probeLegacyPolicy(owner, repo, ref);
    return null;
  } catch (error) {
    if (deriveGhHttpStatus(error) !== 404) {
      throw new Error(
        `cannot confirm idd-policy.json for ${owner}/${repo}@${ref}: this trusted-ref read requires the legacy file to be readable or genuinely absent (404) at this ref -- ${errorText(error)}`,
      );
    }
  }
  const resolution = resolveLayeredPolicy({
    localDocument: { exists: false },
    userGlobalConfig: global.config,
    identity: {
      githubSlug: `${owner}/${repo}`,
      hasGithubOrigin: true,
      mainWorktreeRoot: '',
    },
  });
  return resolution.config;
}
/**
 * kurone-kito/idd-skill#3251: choose the ref a gate trusted-actor list
 * reads `.github/idd/config.json` from. A PR-scoped caller passes the
 * PR base ref; a repository-scoped caller passes `''` and this falls
 * back to the live default branch. Never a local worktree path.
 */
export function selectTrustedConfigRef(baseRefName, liveDefaultBranch) {
  const ref =
    String(baseRefName ?? '').trim() || String(liveDefaultBranch ?? '').trim();
  if (!ref) {
    throw new Error(
      'cannot resolve a trusted ref for .github/idd/config.json: no base ref was supplied and the repository live default branch could not be determined',
    );
  }
  return ref;
}
/**
 * Load `.github/idd/config.json` for the shared gate trusted-actor
 * builder. `baseRefName` is the PR base ref for a PR-scoped read and
 * `''` for a repository-scoped read (the live default branch).
 */
export function loadTrustedActorConfig({
  owner,
  repo,
  baseRefName = '',
  readDefaultBranch = readGithubRepoDefaultBranch,
  fetchEncodedConfig,
}) {
  const ref = selectTrustedConfigRef(
    baseRefName,
    String(baseRefName ?? '').trim() ? null : readDefaultBranch(owner, repo),
  );
  return loadTrustedIddConfig(owner, repo, ref, fetchEncodedConfig);
}
/**
 * Read `forcedHandoff.mode` at a trusted ref through the same loader and
 * normalization F2 applies, so a legacy `forcedHandoffMode` spelling resolves
 * identically on both sides of the gate.
 */
export function readTrustedForcedHandoffMode(
  owner,
  repo,
  ref,
  fetchEncodedConfig,
) {
  try {
    const config = loadTrustedIddConfig(
      owner,
      repo,
      ref,
      fetchEncodedConfig,
      undefined,
      { userGlobalFallback: false },
    );
    if (config === null) {
      return { status: 'other', ref, mode: null };
    }
    const mode = normalizePolicyConfig(config).forcedHandoff.mode;
    return mode === 'human-gated'
      ? { status: 'human-gated', ref }
      : { status: 'other', ref, mode };
  } catch (error) {
    return {
      status: 'unreadable',
      ref,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
/**
 * The shared trusted read behind the provisional-decision readers (#4529,
 * #4958). It selects the ref, loads `.github/idd/config.json` there with the
 * user-global fallback disabled, and validates the whole document against
 * `schemas/policy.schema.json` read at the same ref, so a feature-branch
 * schema change cannot relax validation of the trusted policy. A confirmed
 * absent document returns before any schema read. Nothing here inspects a
 * key: callers inspect only a `valid` document.
 */
function readValidatedTrustedPolicy({
  owner,
  repo,
  baseRefName = '',
  readDefaultBranch = readGithubRepoDefaultBranch,
  fetchEncodedConfig,
  fetchEncodedPolicySchema = fetchEncodedPolicySchemaAtTrustedRef,
}) {
  let ref = '';
  try {
    ref = selectTrustedConfigRef(
      baseRefName,
      String(baseRefName ?? '').trim() ? null : readDefaultBranch(owner, repo),
    );
    const config = loadTrustedIddConfig(
      owner,
      repo,
      ref,
      fetchEncodedConfig,
      undefined,
      { userGlobalFallback: false },
    );
    if (config === null) return { status: 'absent', ref };
    const encodedSchema = fetchEncodedPolicySchema(owner, repo, ref);
    const schema = JSON.parse(
      Buffer.from(encodedSchema.replace(/\n/g, ''), 'base64').toString('utf8'),
    );
    if (!isPlainObject(schema)) {
      throw new Error(
        `expected a JSON object for schemas/policy.schema.json at trusted ref "${ref}"`,
      );
    }
    const schemaKeywordErrors = checkSchemaKeywords(schema);
    if (schemaKeywordErrors.length > 0) {
      const shown = schemaKeywordErrors.slice(0, 10);
      const remainder = schemaKeywordErrors.length - shown.length;
      const suffix = remainder > 0 ? ` (and ${remainder} more)` : '';
      return {
        status: 'unreadable',
        ref,
        error: `trusted repository policy schema has unsupported keywords at ref "${ref}": ${shown.join('; ')}${suffix}`,
      };
    }
    const schemaErrors = validate(config, schema);
    if (schemaErrors.length > 0) {
      const shown = schemaErrors.slice(0, 10);
      const remainder = schemaErrors.length - shown.length;
      const suffix = remainder > 0 ? ` (and ${remainder} more)` : '';
      return {
        status: 'unreadable',
        ref,
        error: `trusted repository policy fails schema validation against policy.schema.json at ref "${ref}": ${shown.join('; ')}${suffix}`,
      };
    }
    return { status: 'valid', ref, config };
  } catch (error) {
    return {
      status: 'unreadable',
      ref,
      error: error instanceof Error ? error.message : String(error),
    };
  }
}
/** The master-switch verdict for one trusted read. */
function dangerouslyAutoDecideFromTrustedRead(read) {
  const { ref } = read;
  const disabled = (reason) => ({
    status: 'disabled',
    enabled: false,
    source: 'repository',
    ref,
    reason,
  });
  const unreadable = (error) => ({
    status: 'unreadable',
    enabled: false,
    source: 'repository',
    ref,
    error,
  });
  if (read.status === 'unreadable') return unreadable(read.error);
  if (read.status === 'absent') return disabled('config-absent');
  const { config } = read;
  if (!Object.hasOwn(config, 'dangerouslyAutoDecide'))
    return disabled('property-absent');
  const value = config.dangerouslyAutoDecide;
  if (typeof value !== 'boolean') {
    return unreadable(
      `dangerouslyAutoDecide must be a boolean when present, got ${value === null ? 'null' : Array.isArray(value) ? 'array' : typeof value}`,
    );
  }
  return value
    ? { status: 'enabled', enabled: true, source: 'repository', ref }
    : disabled('explicit-false');
}
/**
 * Read provisional-decision authority from a trusted repository base ref.
 * PR-scoped callers pass the trusted PR base name; repository-scoped callers
 * omit it and this function resolves the live default branch. Callers must
 * never pass a PR head or feature-worktree ref. Both the policy document and
 * its schema are fetched at that ref so a feature-branch schema change cannot
 * relax validation of the trusted policy. User-global fallback is disabled;
 * malformed values and unreadable policy return `enabled: false` with the
 * cause so they cannot grant authority silently.
 */
// audit:ignore-dead-export: #4529 provides the repository-only authority reader for downstream provisional-decision consumers
export function readTrustedDangerouslyAutoDecide(input) {
  return dangerouslyAutoDecideFromTrustedRead(
    readValidatedTrustedPolicy(input),
  );
}
function everyAutoDecideClass(verdict) {
  const classes = {};
  for (const cls of AUTO_DECIDE_CLASSES) classes[cls] = verdict(cls);
  return classes;
}
/**
 * Read the master switch and every auto-decide class from a trusted
 * repository base ref (#4958). It uses the same trusted read and validation
 * as {@link readTrustedDangerouslyAutoDecide} and inspects keys only after
 * the whole document passes the schema read at the same ref. PR-scoped
 * callers pass the trusted PR base name; repository-scoped callers omit it
 * and this function resolves the live default branch. Callers must never
 * pass a PR head or feature-worktree ref.
 *
 * Any read or validation failure makes every class `unreadable`. As a
 * fail-closed backstop for a trusted-ref schema that is looser than this
 * bundle's, a non-boolean master value or a malformed `autoDecide` that
 * passed that schema is `unreadable` too, never `class-off`. A readable
 * report always carries `confirmationLabelName` (the default when the key or
 * the document is absent), and the caps and `quietWindow` when a class is
 * `enabled`.
 */
export function readTrustedAutoDecideWithConfig(input) {
  const read = readValidatedTrustedPolicy(input);
  const { ref } = read;
  const unreadable = (error) => ({
    report: {
      status: 'unreadable',
      source: 'repository',
      ref,
      master: 'unreadable',
      classes: everyAutoDecideClass(() => 'unreadable'),
      error,
    },
    policyConfig: null,
  });
  const master = dangerouslyAutoDecideFromTrustedRead(read);
  if (master.status === 'unreadable') {
    return unreadable(master.error ?? 'trusted repository policy unreadable');
  }
  try {
    const config = read.status === 'valid' ? read.config : {};
    const diagnostics = new Map(
      inspectAutoDecide(config).map((diagnostic) => [
        diagnostic.class,
        diagnostic,
      ]),
    );
    const malformed = [...diagnostics.values()].find(
      (diagnostic) => diagnostic.verdict === 'malformed',
    );
    if (malformed !== undefined) {
      return unreadable(
        `trusted repository policy has a malformed ${malformed.field ?? 'autoDecide'} at ref "${ref}": ${malformed.reason ?? 'invalid value'}`,
      );
    }
    const masterOn = master.status === 'enabled';
    const classes = everyAutoDecideClass((cls) => {
      if (!masterOn) return 'master-off';
      return diagnostics.get(cls)?.verdict === 'enabled'
        ? 'enabled'
        : 'class-off';
    });
    const effective = normalizePolicyConfig(config).autoDecide;
    const report = {
      status: 'readable',
      source: 'repository',
      ref,
      master: master.status,
      ...(master.reason === undefined ? {} : { masterReason: master.reason }),
      classes,
      confirmationLabelName: effective.confirmationLabelName,
    };
    if (Object.values(classes).includes('enabled')) {
      report.maxPendingConfirmations = effective.maxPendingConfirmations;
      report.maxDecisionsPerClaim = effective.maxDecisionsPerClaim;
      report.quietWindow = effective.worktreeRemnant.quietWindow;
    }
    return {
      report,
      policyConfig: read.status === 'valid' ? read.config : null,
    };
  } catch (error) {
    return unreadable(error instanceof Error ? error.message : String(error));
  }
}
/** Read trusted auto-decide state without exposing the policy snapshot. */
export function readTrustedAutoDecide(input) {
  return readTrustedAutoDecideWithConfig(input).report;
}
/**
 * Whether `branch` exists on the remote. Only a 404 means absent. Any other
 * failure throws, so the caller records it as unreadable instead of treating
 * an unknown branch as one that carries no opt-in.
 */
export function probeRemoteBranch(owner, repo, branch) {
  try {
    ghText([
      'api',
      `repos/${owner}/${repo}/branches/${encodeURIComponent(branch)}`,
      '--jq',
      '.name',
    ]);
    return 'present';
  } catch (error) {
    if (deriveGhHttpStatus(error) === 404) {
      return 'absent';
    }
    throw error;
  }
}
/**
 * Decide whether a forced handoff on `claimBranch` may proceed: every copy the
 * Resume and F2 gates would read must confirm `human-gated`. `openPrs` lists
 * the open pull requests the handoff targets: the one `--pr` names, or every
 * open PR under `--plan` when none is named. An empty list means the handoff
 * targets no PR. With a PR, the copies are its
 * base and the claim branch itself. With none, they are the live default
 * branch and, when the claim branch exists on the remote, that branch. Never
 * throws: a failed read is recorded, so `--plan` can report it and still exit
 * 0.
 */
export function evaluateForcedHandoffPreflight({
  owner,
  repo,
  claimBranch,
  openPrs,
  deps = {},
}) {
  const readMode = deps.readMode ?? readTrustedForcedHandoffMode;
  const readDefaultBranch =
    deps.readDefaultBranch ?? readGithubRepoDefaultBranch;
  const probeBranch = deps.probeBranch ?? probeRemoteBranch;
  const checks = [];
  const readCopy = (kind, label, ref) => {
    let reading;
    try {
      reading = readMode(owner, repo, ref);
    } catch (error) {
      reading = {
        status: 'unreadable',
        ref,
        error: error instanceof Error ? error.message : String(error),
      };
    }
    checks.push({ kind, label, lookup: false, reading });
  };
  if (openPrs.length > 0) {
    const bases = [];
    for (const pr of openPrs) {
      const base = String(pr.baseRefName ?? '').trim();
      if (base === '') {
        checks.push({
          kind: 'pr-base',
          label: `the base branch of PR #${pr.number ?? '?'}`,
          lookup: true,
          reading: {
            status: 'unreadable',
            ref: `PR #${pr.number ?? '?'}`,
            error: `no base ref was returned for PR #${pr.number ?? '?'}`,
          },
        });
      } else if (!bases.includes(base)) {
        bases.push(base);
      }
    }
    for (const base of bases) {
      readCopy('pr-base', `the base branch ${base}`, base);
    }
    readCopy('claim-branch', `the claim branch ${claimBranch}`, claimBranch);
  } else {
    let defaultBranch = '';
    let defaultBranchError = 'could not determine the live default branch';
    try {
      defaultBranch = String(readDefaultBranch(owner, repo) ?? '').trim();
    } catch (error) {
      defaultBranchError =
        error instanceof Error ? error.message : String(error);
    }
    if (defaultBranch === '') {
      checks.push({
        kind: 'default-branch',
        label: 'the live default branch',
        lookup: true,
        reading: {
          status: 'unreadable',
          ref: '',
          error: defaultBranchError,
        },
      });
    } else {
      readCopy(
        'default-branch',
        `the default branch ${defaultBranch}`,
        defaultBranch,
      );
    }
    try {
      if (probeBranch(owner, repo, claimBranch) === 'present') {
        readCopy(
          'claim-branch',
          `the claim branch ${claimBranch}`,
          claimBranch,
        );
      }
    } catch (error) {
      checks.push({
        kind: 'claim-branch',
        label: `the claim branch ${claimBranch}`,
        lookup: true,
        reading: {
          status: 'unreadable',
          ref: claimBranch,
          error: error instanceof Error ? error.message : String(error),
        },
      });
    }
  }
  const failing = checks.find(
    (check) => check.reading.status !== 'human-gated',
  );
  if (!failing) {
    return { ok: true, checks, refusal: null };
  }
  const reading = failing.reading;
  const label = failing.label;
  let cause;
  if (reading.status === 'unreadable') {
    cause = `could not be read (${reading.error})`;
  } else if (reading.status === 'other' && reading.mode !== null) {
    cause = `sets forcedHandoff.mode to ${reading.mode}`;
  } else {
    cause = 'does not set forcedHandoff.mode (no config file or no block)';
  }
  // The step must fix the copy that failed. A copy that could not be looked up
  // needs the lookup restored; a config that could not be read may also be
  // repaired at its source. The claim branch sets the mode itself, or, when it
  // has no forcedHandoff block, takes it from the copy that already confirmed.
  // A merge alone cannot replace a mode the claim branch sets, so the reader's
  // "disabled" for a missing block is not told apart from an explicit one here.
  let sequence;
  if (reading.status === 'unreadable') {
    sequence = failing.lookup
      ? 'Restore the read named above, then rerun.'
      : 'Restore the read named above, then rerun. If the error reports that the committed .github/idd/config.json is not valid JSON or is not a JSON object, repair that file through its normal path, then rerun.';
  } else if (failing.kind === 'claim-branch') {
    sequence =
      openPrs.length > 0
        ? `Set forcedHandoff.mode to human-gated on the claim branch ${claimBranch} through its normal path, or, when that branch has no forcedHandoff block, merge the PR's base branch into it and push the merge, then rerun. The merge gate reads the base-branch config, so only the base branch's opt-in counts for it.`
        : `Set forcedHandoff.mode to human-gated on the claim branch ${claimBranch}, or, when that branch has no forcedHandoff block, merge the default branch into it and push the merge, then rerun.`;
  } else if (openPrs.length > 0) {
    sequence = `Commit the opt-in to the base branch through its normal pull-request path, merge that branch into the PR branch ${claimBranch} and push the merge, then rerun. The merge gate reads the base-branch config, so the opt-in must land there, not only on the PR branch.`;
  } else {
    sequence =
      'Commit the opt-in to the default branch through its normal pull-request path, then rerun.';
  }
  return {
    ok: false,
    checks,
    refusal: `forced handoff refused: ${label} ${cause}, and forced handoff needs forcedHandoff.mode to be human-gated there. The successor would stop at Resume or F2 with claim-id-mismatch. ${sequence}`,
  };
}
/**
 * Read and parse a policy config file for the nine `--policy`/`--config`
 * aware helpers (#1721), converging the read-and-parse failure semantics
 * `discover-shared-file-overlap.mts` originally documented on its own:
 *
 * - An explicitly-supplied `policyPath` (non-empty) throws on **any**
 *   failure — missing, unreadable, or malformed — naming the resolved path
 *   and the underlying message. An operator who passes `--policy` has
 *   stated that the file matters; silently falling back to defaults would
 *   discard that intent.
 * - The default path (`policyPath` empty or omitted) reads the layered policy
 *   (#3820): the repository file over the selected user-global override over
 *   the user-global base. `config` is `null` only when no tier exists at all,
 *   the legitimate "no IDD config anywhere" case. A repository file that
 *   exists but cannot be read, such as a syntax error, a permission error, or
 *   a dangling symlink, still throws: an existing-but-broken config is never
 *   silently equivalent to "absent".
 * - An explicit path reads only that file, with no user-global layers, and
 *   throws when that file is missing, unreadable, or malformed.
 * - A file that parses as valid JSON but whose top-level value is not a
 *   plain object (`null`, an array, a string, a number, a boolean) is
 *   rejected the same way as a syntax error, for both the explicit and
 *   default path. `JSON.parse('null')` succeeds and returns `null`, which
 *   — left unchecked — would be indistinguishable from this function's own
 *   "absent" sentinel and silently re-open exactly the fail-open gap this
 *   function exists to close.
 *
 * Callers keep their own shape normalization (field extraction, defaults
 * for individual fields, etc.) on top of the raw `config` this returns —
 * this function converges only the read-and-parse step, not per-helper
 * field semantics. `loadIddConfig()` above is intentionally not reused
 * here: its null-on-any-error contract does not distinguish "absent" from
 * "malformed", which is exactly the distinction this function exists to
 * make.
 */
export function loadPolicyConfig(policyPath) {
  const explicit = typeof policyPath === 'string' && policyPath.length > 0;
  if (explicit) return readRepositoryPolicyFile(policyPath);
  // #3820: the default path reads tiers 1-3. An explicit `--policy` path
  // still reads only that file, so the layered loader is not used for it.
  const path = resolve(process.cwd(), DEFAULT_POLICY_CONFIG_PATH);
  const loaded = loadLayeredLocalPolicy();
  if (loaded.local.diagnostic !== undefined) {
    throw new Error(
      `failed to load policy from ${path}: ${loaded.local.diagnostic}`,
    );
  }
  return { path, config: loaded.config };
}
/**
 * The repository's own policy file, with no user-global layers. A caller that
 * attributes a value to the repository (the fragment resolvers, and the
 * issue-authoring delegate's wait ceiling) reads this, never the layered
 * result of {@link loadPolicyConfig}. Otherwise a value from the user-global
 * file would be reported as repository-local.
 */
export function readRepositoryPolicyFile(policyPath) {
  const explicit = typeof policyPath === 'string' && policyPath.length > 0;
  const path = resolve(
    process.cwd(),
    explicit ? policyPath : DEFAULT_POLICY_CONFIG_PATH,
  );
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!isPlainObject(parsed)) {
      // A syntactically-valid top-level scalar/array/`null` is still a
      // malformed *policy config* -- reject it the same way a syntax error
      // is rejected below, rather than letting `JSON.parse('null')` in
      // particular masquerade as this function's own "absent" sentinel.
      throw new Error(
        `expected a JSON object at the top level, got ${describeJsonValueKind(parsed)}`,
      );
    }
    return { path, config: parsed };
  } catch (error) {
    if (!explicit && isEnoentError(error)) {
      // #5404: Windows reports ENOENT for an entry below a regular `.github`,
      // which WSL reports as ENOTDIR. A blocked ancestor therefore refuses
      // here, as the POSIX read does, instead of reading as an absent policy.
      if (!isPolicyPathBlockedByAncestor(path)) {
        return { path, config: null };
      }
      throw new Error(
        `failed to load policy from ${path}: a non-directory or unreadable ancestor blocks the path`,
      );
    }
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`failed to load policy from ${path}: ${message}`);
  }
}
/** True when `value` is a non-null, non-array JSON object. */
function isPlainObject(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/** Short human-readable description of a non-object parsed JSON value. */
function describeJsonValueKind(value) {
  if (value === null) {
    return 'null';
  }
  if (Array.isArray(value)) {
    return 'an array';
  }
  return `a ${typeof value}`;
}
/**
 * True for a config-root that cannot be resolved against the process cwd.
 * On Windows: drive-letter (`C:\…` / `C:/…`) or UNC (`\\server\…`) only.
 * On POSIX: `/…` only (not `//…`, not a Windows drive or UNC string).
 * Rejects relative paths and Windows current-drive roots such as `\config`,
 * which `path.isAbsolute` treats as absolute on win32.
 */
export function isQualifiedConfigRoot(value) {
  if (process.platform === 'win32') {
    return /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
  }
  return value.startsWith('/') && !value.startsWith('//');
}
/** True when `error` is a Node.js filesystem error with `code: 'ENOENT'`. */
function isEnoentError(error) {
  return typeof error === 'object' && error !== null && error.code === 'ENOENT';
}
/** Directory name under XDG/`$HOME/.config` for the operator-global IDD file. */
export const USER_GLOBAL_CONFIG_DIRNAME = 'idd-skill';
/** Basename of the operator-global IDD policy file. */
export const USER_GLOBAL_CONFIG_FILENAME = 'config.json';
/**
 * Resolve the user-global IDD config path: `$XDG_CONFIG_HOME/idd-skill/config.json`
 * when `XDG_CONFIG_HOME` is a non-empty **qualified** root, otherwise
 * `$HOME/.config/idd-skill/config.json` when `$HOME` is a qualified root.
 * A qualified root is platform-specific (POSIX `/…`; Windows drive letter
 * or UNC) — a non-empty but relative or cross-platform-unsafe value is
 * ignored rather than joined against the process cwd. Returns `undefined`
 * when neither base directory is usable. Never calls `os.homedir()`.
 */
export function resolveUserGlobalConfigPath(options) {
  const env = options?.env ?? process.env;
  const xdg =
    typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  if (xdg.length > 0 && isQualifiedConfigRoot(xdg)) {
    return join(xdg, USER_GLOBAL_CONFIG_DIRNAME, USER_GLOBAL_CONFIG_FILENAME);
  }
  const homeCandidate =
    typeof options?.homedir === 'string' && options.homedir.length > 0
      ? options.homedir
      : typeof env.HOME === 'string'
        ? env.HOME
        : '';
  const home = homeCandidate.trim();
  if (home.length === 0 || !isQualifiedConfigRoot(home)) {
    return undefined;
  }
  return join(
    home,
    '.config',
    USER_GLOBAL_CONFIG_DIRNAME,
    USER_GLOBAL_CONFIG_FILENAME,
  );
}
/**
 * #3820: the user-global layers a fragment resolver reads, with the override
 * selected for this repository already applied through the layered resolver.
 * The repository-local fragment still wins outright, as before. Under
 * `GITHUB_ACTIONS=true` the user-global layers are not read. A present file
 * whose top level is not an object is returned unchanged, so the resolver's
 * own malformed-value handling still applies.
 */
function resolveUserGlobalFragmentSource(options) {
  const env = options?.env ?? process.env;
  if (env.GITHUB_ACTIONS === 'true') return undefined;
  const global = loadUserGlobalPolicyDocument({
    env: options?.env,
    path: options?.globalConfigPath,
    homedir: options?.homedir,
  });
  if (global.status !== 'present') return undefined;
  if (!isPlainObject(global.config)) return global.config;
  const cwd = process.cwd();
  const identity = Array.isArray(global.config.overrides)
    ? deriveIdentityOrFallback(cwd)
    : { githubSlug: null, hasGithubOrigin: false, mainWorktreeRoot: cwd };
  return resolveLayeredPolicy({
    localDocument: { exists: false },
    userGlobalConfig: global.config,
    identity,
  }).config;
}
/**
 * Read the operator-global policy file for C1 delegate inheritance.
 *
 * Missing, unreadable, non-JSON, and non-object documents are `absent`
 * (non-fatal). Callers must not merge this document into repository
 * policy. {@link resolveEffectiveCritiqueLoopDelegate} reads only
 * `critiqueLoop.delegate`, and
 * {@link resolveEffectiveIssueAuthoringDelegate} reads only
 * `issueAuthoring.adversarialReview.delegate`. Opt-in to local C1 or
 * issue-authoring resolution; CI and merge helpers must not call this.
 */
export function loadUserGlobalPolicyDocument(options) {
  const path =
    typeof options?.path === 'string' && options.path.length > 0
      ? options.path
      : resolveUserGlobalConfigPath(options);
  if (path === undefined) {
    return { status: 'absent' };
  }
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!isPlainObject(parsed)) {
      return { status: 'absent', path };
    }
    return { status: 'present', path, config: parsed };
  } catch {
    return { status: 'absent', path };
  }
}
/**
 * Opt-in C1 entry: resolve the effective critique delegate from the
 * repository-local document plus an optional user-global file. Does not
 * run as a side effect of {@link loadIddConfig} or {@link loadPolicyConfig}.
 */
export function resolveEffectiveCritiqueLoopDelegateFromEnv(options) {
  const localConfig =
    options && Object.hasOwn(options, 'localConfig')
      ? options.localConfig
      : readRepositoryPolicyFile(options?.localPolicyPath).config;
  const local = inspectCritiqueLoopDelegateLayer(localConfig);
  if (local.status !== 'absent') {
    return resolveEffectiveCritiqueLoopDelegate({ localConfig });
  }
  return resolveEffectiveCritiqueLoopDelegate({
    localConfig,
    globalConfig: resolveUserGlobalFragmentSource(options),
  });
}
/**
 * Opt-in C-phase entry: resolve the effective `critiqueLoop.telemetryHook`
 * from the repository-local document plus an optional user-global file
 * (#2679). Structurally identical control flow to
 * {@link resolveEffectiveCritiqueLoopDelegateFromEnv}: repository-local
 * always wins outright when present (configured, disabled, or malformed);
 * only when repository-local is entirely absent does the user-global
 * fragment apply. Does not run as a side effect of {@link loadIddConfig} or
 * {@link loadPolicyConfig}.
 */
export function resolveEffectiveCritiqueLoopTelemetryHookFromEnv(options) {
  const localConfig =
    options && Object.hasOwn(options, 'localConfig')
      ? options.localConfig
      : readRepositoryPolicyFile(options?.localPolicyPath).config;
  const local = inspectCritiqueLoopTelemetryHookLayer(localConfig);
  if (local.status !== 'absent') {
    return resolveEffectiveCritiqueLoopTelemetryHook({ localConfig });
  }
  return resolveEffectiveCritiqueLoopTelemetryHook({
    localConfig,
    globalConfig: resolveUserGlobalFragmentSource(options),
  });
}
/**
 * Opt-in issue-authoring entry: resolve
 * `issueAuthoring.adversarialReview.delegate` from the repository-local
 * document plus an optional user-global file (#3599). Does not read
 * `critiqueLoop.delegate` and does not run as a side effect of
 * {@link loadIddConfig} or {@link loadPolicyConfig}.
 */
export function resolveEffectiveIssueAuthoringDelegateFromEnv(options) {
  const localConfig =
    options && Object.hasOwn(options, 'localConfig')
      ? options.localConfig
      : readRepositoryPolicyFile(options?.localPolicyPath).config;
  const local = inspectIssueAuthoringDelegateLayer(localConfig);
  if (local.status !== 'absent') {
    return resolveEffectiveIssueAuthoringDelegate({ localConfig });
  }
  return resolveEffectiveIssueAuthoringDelegate({
    localConfig,
    globalConfig: resolveUserGlobalFragmentSource(options),
  });
}
