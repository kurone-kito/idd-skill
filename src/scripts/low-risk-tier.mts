// idd-generated-from: src/scripts/low-risk-tier.mts
//
// The scripts/low-risk-tier.mjs copy is generated from the .mts source named
// above by `pnpm run build`. Edit the .mts source, never the generated .mjs.
// See docs/typescript-sources.md.
//
// Classifier for the low-risk review tier (kurone-kito/idd-skill#5460, roadmap
// #5459; the rule is decisions 1 and 5 recorded on #5349). A pull request is
// low risk only when every changed file is under `docs/` or `tests/` and no
// changed file is a safety path. Safety paths always override the allowlist,
// and dependabot pull requests get no exemption. This module only classifies:
// it is a pure function over a list of paths that reads no file, calls no API,
// and enforces nothing itself.

/** Directory prefixes that always override the allowlist. */
const SAFETY_PREFIXES: readonly string[] = [
  'src/',
  'scripts/',
  'bin/',
  '.github/workflows/',
  '.github/idd/',
  '.github/instructions/',
  'idd-template/',
];

/** Exact root files that always override the allowlist. */
const SAFETY_ROOT_FILES: readonly string[] = ['package.json', 'pnpm-lock.yaml'];

/** The only directories a low-risk change may touch. */
const LOW_RISK_PREFIXES: readonly string[] = ['docs/', 'tests/'];

/**
 * A path is malformed when it starts with `./` or `/`, contains a backslash,
 * or has a `..` segment. The segment is compared whole, so a name such as
 * `a..b.md` is well formed. A malformed path is never normalized by guessing.
 */
function isMalformedPath(path: string): boolean {
  return (
    path.startsWith('./') ||
    path.startsWith('/') ||
    path.includes('\\') ||
    path.split('/').includes('..')
  );
}

/**
 * Tell whether one repository-relative path is a safety path. The empty string
 * and a malformed path fail closed, so both count as safety paths. A root
 * file name matches only at the root, so `docs/package.json` is not one.
 */
export function isSafetyPath(path: string): boolean {
  if (path === '' || isMalformedPath(path)) return true;
  return (
    SAFETY_PREFIXES.some((prefix) => path.startsWith(prefix)) ||
    SAFETY_ROOT_FILES.includes(path)
  );
}

/**
 * Classify a pull request from every changed path. The caller passes every new
 * path and every previous path of a renamed file in one list. `lowRisk` is
 * `false` for an empty list, for any safety path, and for any path outside
 * `docs/` and `tests/`; `reason` names the first of those that applies.
 * `safetyPathHits` lists every safety path in input order.
 */
// audit:ignore-dead-export: consumed by the audit output of a later roadmap; remove this comment when that child lands
export function classifyLowRiskTier(paths: readonly string[]): {
  lowRisk: boolean;
  reason: string;
  safetyPathHits: string[];
} {
  const safetyPathHits = paths.filter(isSafetyPath);
  if (paths.length === 0) {
    return {
      lowRisk: false,
      reason: 'the changed-path list is empty',
      safetyPathHits,
    };
  }
  if (safetyPathHits.length > 0) {
    return {
      lowRisk: false,
      reason: 'a changed path is a safety path',
      safetyPathHits,
    };
  }
  if (
    !paths.every((path) =>
      LOW_RISK_PREFIXES.some((prefix) => path.startsWith(prefix)),
    )
  ) {
    return {
      lowRisk: false,
      reason: 'a changed path is not under docs/ or tests/',
      safetyPathHits,
    };
  }
  return {
    lowRisk: true,
    reason: 'every changed path is under docs/ or tests/',
    safetyPathHits,
  };
}
