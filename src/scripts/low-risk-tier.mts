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

/** The reason for one head's verdict. It names the first path that decides it. */
function headReason(
  paths: readonly string[],
  verdict: { lowRisk: boolean; safetyPathHits: string[] },
): string {
  const hit = verdict.safetyPathHits[0];
  if (hit !== undefined) return `${hit} is a safety path`;
  if (paths.length === 0) return 'the changed-file list is empty';
  if (verdict.lowRisk) return 'every changed file is under docs/ or tests/';
  const outside =
    paths.find(
      (path) => !LOW_RISK_PREFIXES.some((prefix) => path.startsWith(prefix)),
    ) ?? '';
  return `${outside} is not under docs/ or tests/`;
}

/**
 * The low-risk verdict of one head (kurone-kito/idd-skill#5506). The caller
 * passes the changed-file record and the copilot state it read from GitHub.
 * A file list that is not `complete` is never low risk, and a copilot state
 * that is not known is pending, so both fail closed. `tier` is `low-risk` only
 * when every path, the new and the previous paths of a rename alike, is under
 * `docs/` or `tests/` and none is a safety path.
 */
// audit:ignore-dead-export: consumed by the merge-side waiver child and the later phase-2 children of roadmap #5504; remove this comment when those children land
export function lowRiskTierHead(input: {
  changed: {
    state: string;
    paths: readonly string[];
    previousPaths: readonly string[];
  } | null;
  copilot: { known: boolean; pending: boolean };
}): {
  tier: 'low-risk' | 'review-required';
  reason: string;
  safetyPathHits: string[];
  copilotPending: boolean;
} {
  const copilotPending = !input.copilot.known || input.copilot.pending;
  const changed = input.changed;
  if (changed === null || changed.state !== 'complete') {
    return {
      tier: 'review-required',
      reason: 'the changed-file list is unknown',
      safetyPathHits: [],
      copilotPending,
    };
  }
  const combined = [...changed.paths, ...changed.previousPaths];
  const verdict = classifyLowRiskTier(combined);
  return {
    tier: verdict.lowRisk ? 'low-risk' : 'review-required',
    reason: headReason(combined, verdict),
    safetyPathHits: verdict.safetyPathHits,
    copilotPending,
  };
}

/**
 * The one safety-path check that every refusal in this module shares, the
 * cross-check of a second changed-file read included. The caller passes new and
 * previous paths in one list. `safetyPathHits` lists every safety path in input
 * order, and `refused` is `true` when there is at least one.
 */
export function safetyPathRefusal(paths: readonly string[]): {
  refused: boolean;
  safetyPathHits: string[];
} {
  const safetyPathHits = paths.filter(isSafetyPath);
  return { refused: safetyPathHits.length > 0, safetyPathHits };
}

/** One changed-file read: the new paths and the previous paths of renames. */
type PathLists = {
  paths: readonly string[];
  previousPaths: readonly string[];
};

/**
 * The first path at which two sorted lists differ, taken from `first` when both
 * lists have an element there. When one list is a prefix of the other, it is
 * the first extra element of the longer list. `null` means the lists are equal.
 */
function firstDifference(
  first: readonly string[],
  independent: readonly string[],
): string | null {
  const length = Math.max(first.length, independent.length);
  for (let index = 0; index < length; index += 1) {
    const a: string | undefined = first[index];
    const b: string | undefined = independent[index];
    if (a !== b) return a ?? b ?? null;
  }
  return null;
}

function sortedCopy(paths: readonly string[]): string[] {
  return [...paths].sort();
}

/**
 * Cross-check a low-risk verdict against an independent second read of the
 * changed files (kurone-kito/idd-skill#5524). `first` is the record the verdict
 * was computed from, and `independent` is the second read, or `null` when that
 * read failed. A verdict that is not `low-risk` is returned as it is, and
 * `independent` is not read. Otherwise the first rule that applies decides: a
 * failed read, a safety path in the independent read, or a difference between
 * the two sorted lists refuses the tier as `review-required`, and a verdict
 * with no such rule is returned unchanged. Every refusal has an empty
 * `safetyPathHits`, because the first read has no safety path at this point
 * and the independent hit is named in `reason`.
 */
export function crossCheckLowRiskTier(input: {
  verdict: ReturnType<typeof lowRiskTierHead>;
  first: PathLists;
  independent: PathLists | null;
}): ReturnType<typeof lowRiskTierHead> {
  if (input.verdict.tier !== 'low-risk') return input.verdict;
  const refuse = (reason: string): ReturnType<typeof lowRiskTierHead> => ({
    tier: 'review-required',
    reason,
    safetyPathHits: [],
    copilotPending: input.verdict.copilotPending,
  });
  const { independent } = input;
  if (independent === null) {
    return refuse('the independent changed-file read failed');
  }
  const refusal = safetyPathRefusal([
    ...independent.paths,
    ...independent.previousPaths,
  ]);
  if (refusal.refused) {
    return refuse(
      `${refusal.safetyPathHits[0]} is a safety path in the independent read`,
    );
  }
  const difference =
    firstDifference(
      sortedCopy(input.first.paths),
      sortedCopy(independent.paths),
    ) ??
    firstDifference(
      sortedCopy(input.first.previousPaths),
      sortedCopy(independent.previousPaths),
    );
  if (difference !== null) {
    return refuse(`the two changed-file reads differ at ${difference}`);
  }
  return input.verdict;
}
