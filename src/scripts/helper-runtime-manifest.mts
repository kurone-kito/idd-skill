#!/usr/bin/env node
// idd-generated-from: src/scripts/helper-runtime-manifest.mts
//
// The scripts/helper-runtime-manifest.mjs copy is generated from the .mts
// source named above by `pnpm run build`. Edit the .mts source, never the
// generated .mjs. See docs/typescript-sources.md.

import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, isAbsolute, relative, resolve, sep } from 'node:path';
import { resolveBundleRoot } from './bundle-root.mts';
import { parseCliArgs } from './cli-args.mts';
import type { HelperCliResult } from './helper-cli-runner.mts';
import {
  applyHelperCliOutcomeWhenDisabled,
  isHelperErrorEnvelopeEnabled,
  markCliUsageError,
  runHelperCli,
} from './helper-cli-runner.mts';
import {
  HELPER_RUNTIME_LAUNCHERS,
  inspectHelperRuntimeConfig,
} from './policy-helpers.mts';

// Resolve the package/bundle root via the shared resolveBundleRoot (issue
// #3238): the nearest ancestor containing schemas/policy.schema.json,
// falling back to the nearest ancestor containing package.json. This is
// location-independent, so it returns the same root whether this module
// runs as the emitted scripts/helper-runtime-manifest.mjs (one level
// deep), the src/scripts/helper-runtime-manifest.mts source under Node
// type-stripping (two levels deep), or is imported by another module — a
// fixed `..` from import.meta.dirname would resolve to src/ for the
// source.
const PACKAGE_ROOT = resolveBundleRoot(import.meta.dirname);

interface HelperCommand {
  id: string;
  scriptName: string;
  binName: string;
  entryPath: string;
  vendoredCommand: string;
  description: string;
  contractPaths?: string[];
}

/**
 * A source-repository helper may have a narrowly supported package-manager
 * path without becoming an adopter-facing command or package.json script.
 * Keep such paths explicit in the runtime manifest so documentation and
 * invocation guards cannot accidentally treat an unregistered direct path as
 * a general helper surface (issue #3571, building on the profile mismatch
 * regression tracked by #1674).
 */
export const PACKAGE_MANAGER_ONLY_HELPERS = [
  {
    id: 'verify-import-mirror',
    sourceEntryPath: 'scripts/verify-import-mirror.mjs',
    installedEntryPath:
      'node_modules/@kurone-kito/idd-skill/scripts/verify-import-mirror.mjs',
    invocation:
      'node node_modules/@kurone-kito/idd-skill/scripts/verify-import-mirror.mjs',
  },
] as const;

interface ManagedFile {
  sourcePath: string;
  targetPath: string;
}

interface PackageMetadata {
  name: string;
  repository: string;
  nodeEngines: string;
  version: string;
}

// Discloses that HELPER_COMMANDS / commandCatalog below describe only the
// currently executing helper build, never the --package-spec target
// (idd-skill#1923). A string enum (not a boolean) so it stays extensible if
// the issue's explicitly-deferred larger alternative -- fetching the
// --package-spec target's own bin field -- ever ships as its own follow-up
// with a second scope value.
interface RunningBuildDisclosure {
  version: string;
  commandListScope: 'running-build';
}

interface LockfileMatch {
  filename: string;
  manager: string;
}

interface RuntimeEvidence {
  hasPackageJson: boolean;
  declaredPackageManager: string;
  lockfileMatches: LockfileMatch[];
  detectedPackageManager: string;
  packageJsonOnly: boolean;
  ambiguousPackageManager: boolean;
}

interface Recommendation {
  profile: string;
  packageManager: string;
  reason: string;
  evidence: RuntimeEvidence;
}

interface ProfileEntry {
  profile: string;
  launcher?: LauncherResolution;
  description: string;
  packageManager: string;
  installCommand: string;
  managedDependencies: { devDependencies: Record<string, string> };
  managedPackageJsonScripts: Record<string, string>;
  managedFiles: ManagedFile[];
  commands: Record<string, string>;
  notes: string[];
  // Only the vendored-node profile vends files into the adopter
  // repository, so only it recommends `<path> linguist-vendored`
  // .gitattributes lines (one per managed file). Other profiles omit
  // this field entirely.
  recommendedGitattributes?: string[];
  // Only the user-global profile has an operator-level uninstall step,
  // so only it carries this field; other profiles omit it.
  uninstallCommand?: string;
  // Set only when installCommand is empty for a reason the operator can act
  // on (for example Yarn Berry under user-global, or no package manager
  // detected), so the report says why instead of leaving the operator to
  // guess. Profiles that always have an install step omit this field.
  installUnavailableReason?: string;
}

// Yarn Berry (2 or later) has no global install, so the user-global profile
// cannot be installed through it. "classic" is Yarn 1; "unknown" means the
// repository declares a Yarn flavor we could not read, and the install
// command is withheld rather than guessed.
type YarnFlavor = 'classic' | 'berry' | 'unknown';

interface ManifestArgs {
  help: boolean;
  profile: string;
  launcher?: string;
  fromProfile: string;
  packageManager: string;
  packageSpec: string;
  targetRoot: string;
}

const PACKAGE_MANAGERS = ['npm', 'pnpm', 'yarn'];
// Exported so other onboarding-stage CLIs (e.g. idd-onboard.mts's --import
// mode) can validate a --profile flag against the same canonical set
// instead of hand-maintaining a second copy of these names.
export const PROFILE_NAMES = [
  'package-manager',
  'vendored-node',
  'ephemeral-npx',
  'instructions-only',
  'user-global',
];
const PACKAGE_NAME = '@kurone-kito/idd-skill';
// Every global uninstall a user-global install could have been made with. The
// repository cannot tell which manager installed the operator's copy, so a
// switch away from user-global lists all of them and the operator runs the one
// that matches their own install. Declared above the import.meta.main trigger
// below, which can run main() before later module-level consts are initialized.
const USER_GLOBAL_UNINSTALL_COMMANDS = [
  `npm uninstall -g ${PACKAGE_NAME}`,
  `pnpm remove -g ${PACKAGE_NAME}`,
  `yarn global remove ${PACKAGE_NAME}`,
];
const DEFAULT_PACKAGE_SPEC =
  'https://codeload.github.com/kurone-kito/idd-skill/tar.gz/refs/heads/main';
const SOURCE_REPOSITORY = 'github:kurone-kito/idd-skill';
const PACKAGE_SPEC_PIN_HINT =
  'Pass --package-spec with a pinned tarball URL or reviewed commit archive when you need reproducible helper imports.';
// Same two candidate filenames and first-present-wins precedence as
// idd-doctor.mts's LIVE_CONFIG_CANDIDATE_FILES / resolveConfiguredHelperRuntime
// (idd-skill#1731): `.github/idd/config.json` is canonical, `idd-policy.json`
// is the legacy top-level name a repository may still use. Kept as a small,
// self-contained local read here rather than importing idd-doctor.mts, which
// would pull the whole doctor tool into this file's own vendored-node
// managedFiles import-graph walk (collectVendoredFiles below) for every
// profile that resolves this command's entry path.
const LIVE_CONFIG_CANDIDATE_FILES = [
  '.github/idd/config.json',
  'idd-policy.json',
];
// Deliberately not a hardcoded release number: a literal version string
// would silently go stale at the next release with no drift guard (unlike
// nodeEngines, which is unknown when no source declaration is available) --
// exactly the misleading-output class idd-skill#1923 exists to fix. Only
// reached for a foreign/missing package.json root; the source repo,
// package-manager, and ephemeral-npx paths always read the real version.
const PACKAGE_VERSION_FALLBACK = 'unknown';
const SCRIPT_FILE_EXTENSIONS = ['.mjs', '.js', '.json'];
// The closure scanner's tables (issue #4917), declared above the
// import.meta.main trigger for the same reason as the constants above. A `/`
// after one of these keywords, or after any punctuator but these expression
// ends, starts a regular expression literal.
const REGEX_AFTER_KEYWORDS = new Set([
  'await',
  'case',
  'default',
  'delete',
  'do',
  'else',
  'in',
  'instanceof',
  'new',
  'of',
  'return',
  'throw',
  'typeof',
  'void',
  'yield',
]);
const EXPRESSION_END_PUNCTUATORS = new Set([')', ']', '}', '++', '--']);
// A `{` after one of these keywords opens an object literal, not a block.
const EXPRESSION_KEYWORDS = new Set(
  [...REGEX_AFTER_KEYWORDS].filter(
    (keyword) => keyword !== 'do' && keyword !== 'else',
  ),
);
// The `)` that closes one of these heads is followed by a statement.
const CONTROL_HEAD_KEYWORDS = new Set(['for', 'if', 'while', 'with']);
// A bin wrapper imports `runHelper` from bin/run-helper.mjs and passes it a
// script path, which run-helper resolves against its own directory and spawns
// rather than imports. The closure follows that script as a delegated entry,
// because the wrapper cannot run without it.
const RUN_HELPER_MODULE_PATTERN = /(?:^|\/)run-helper(?:\.[cm]?[jt]s)?$/;
const EXTRA_RUNTIME_FILES_INITIALIZER_LOCATOR =
  'const EXTRA_RUNTIME_FILES = new Map<string, string[]>([';
// Runtime data files a helper reads at execution time (not via `import`),
// so the import-graph walk cannot discover them. A consumer that vendors
// exactly `managedFiles` must still receive these or the helper crashes on a
// missing path. The drift guard in tests/helper-runtime-manifest.test.mts
// asserts the vendored-node managedFiles include every data path
// validate-schemas references, so this list must stay complete.
const EXTRA_RUNTIME_FILES = new Map<string, string[]>([
  [
    'scripts/idd-activation.mjs',
    [
      'schemas/distribution-manifest.schema.json',
      'schemas/distribution-selection.schema.json',
    ],
  ],
  // The Windows no-follow open spawns this sibling script by path; the import
  // graph only pulls in the .mjs, so ship the .ps1 with every helper that
  // closes over windows-nofollow (issue #5290).
  ['scripts/windows-nofollow.mjs', ['src/scripts/windows-nofollow.ps1']],
  // claimed-push runs the stall watchdog by path (issue #5413) on the direct
  // win32 gate path. The import graph does not follow that spawn, so ship the
  // watchdog with every installation of claimed-push, or its gate never starts.
  ['scripts/claimed-push.mjs', ['scripts/pre-push-watchdog.mjs']],
  ['scripts/advisory-wait-policy.mjs', ['schemas/policy.schema.json']],
  // validate-schemas validates every schema/fixture pair in its CLI `cases`
  // table by reading the files directly; none of them are imported.
  [
    'scripts/validate-schemas.mjs',
    [
      'schemas/advisory-wait-state.schema.json',
      'schemas/claim-marker.schema.json',
      'schemas/forced-handoff-marker.schema.json',
      'schemas/idd-merge-execute.schema.json',
      'schemas/live-status-digest.schema.json',
      'schemas/phase-graph.json',
      'schemas/phase-graph.schema.json',
      'schemas/policy.schema.json',
      'schemas/user-global-config.schema.json',
      'schemas/pre-merge-readiness.schema.json',
      'schemas/onboarding-hearing-catalog.schema.json',
      'schemas/onboarding-hearing-transcript.schema.json',
      'schemas/provisional-decision-record.schema.json',
      'fixtures/schemas/advisory-wait-state.invalid.json',
      'fixtures/schemas/advisory-wait-state.valid.json',
      'fixtures/schemas/claim-marker.invalid.json',
      'fixtures/schemas/claim-marker.valid.json',
      'fixtures/schemas/forced-handoff-marker.invalid.json',
      'fixtures/schemas/forced-handoff-marker.valid.json',
      'fixtures/schemas/idd-merge-execute.invalid.json',
      'fixtures/schemas/idd-merge-execute.valid.json',
      'fixtures/schemas/live-status-digest.invalid.json',
      'fixtures/schemas/live-status-digest.valid.json',
      'fixtures/schemas/phase-graph.invalid.json',
      'fixtures/schemas/phase-graph.valid.json',
      'fixtures/schemas/policy.invalid.json',
      'fixtures/schemas/policy.valid.json',
      'fixtures/schemas/user-global-config.invalid.json',
      'fixtures/schemas/user-global-config.valid.json',
      'fixtures/schemas/pre-merge-readiness.invalid.json',
      'fixtures/schemas/pre-merge-readiness.valid.json',
      'fixtures/schemas/onboarding-hearing-catalog.invalid.json',
      'fixtures/schemas/onboarding-hearing-catalog.valid.json',
      'fixtures/schemas/onboarding-hearing-transcript.invalid.json',
      'fixtures/schemas/onboarding-hearing-transcript.valid.json',
      'fixtures/schemas/provisional-decision-record.invalid.json',
      'fixtures/schemas/provisional-decision-record.valid.json',
    ],
  ],
]);

const HELPER_COMMANDS: HelperCommand[] = [
  {
    id: 'activation',
    scriptName: 'idd:activation',
    binName: 'idd-activation',
    entryPath: 'scripts/idd-activation.mjs',
    vendoredCommand: 'node scripts/idd-activation.mjs',
    description:
      'Decide whether IDD applies to the current repository and report the instructions root to read, without network access or writes.',
  },
  {
    id: 'advisory-comment-debounce',
    scriptName: 'idd:advisory-comment-debounce',
    binName: 'idd-advisory-comment-debounce',
    entryPath: 'scripts/advisory-comment-debounce.mjs',
    vendoredCommand: 'node scripts/advisory-comment-debounce.mjs',
    description:
      'Decide whether a debounce-guarded workflow rerun step should skip its own --apply call because a newer IDD-originated PR comment or review event has already landed.',
  },
  {
    id: 'advisory-convergence',
    scriptName: 'idd:advisory-convergence',
    binName: 'idd-advisory-convergence',
    entryPath: 'scripts/advisory-convergence.mjs',
    vendoredCommand: 'node scripts/advisory-convergence.mjs',
    description:
      'Assert whether the primary advisory bot has converged on the current PR HEAD, with an exit-code contract via --assert.',
    contractPaths: ['schemas/advisory-convergence.schema.json'],
  },
  {
    id: 'advisory-wait-state',
    scriptName: 'idd:advisory-wait-state',
    binName: 'idd-advisory-wait-state',
    entryPath: 'scripts/advisory-wait-state.mjs',
    vendoredCommand: 'node scripts/advisory-wait-state.mjs',
    description:
      'Collect advisory-wait state without mutating PR review state.',
    contractPaths: ['schemas/advisory-wait-state.schema.json'],
  },
  {
    id: 'audit-authored-issue',
    scriptName: 'idd:audit-authored-issue',
    binName: 'idd-audit-authored-issue',
    entryPath: 'scripts/audit-authored-issue.mjs',
    vendoredCommand: 'node scripts/audit-authored-issue.mjs',
    description:
      'Mechanically audit a drafted issue body against the issue-authoring contract: the autopilot-suitability marker, its blocked-by-human cross-field rule, markerPrefix consistency, required headings, dependency-marker rules, visible/hidden footer agreement, and (given pre-fetched comments) the owner-marker/publication-token trail.',
  },
  {
    id: 'audit-pr-cleanup',
    scriptName: 'idd:audit-pr-cleanup',
    binName: 'idd-audit-pr-cleanup',
    entryPath: 'scripts/audit-pr-cleanup.mjs',
    vendoredCommand: 'node scripts/audit-pr-cleanup.mjs',
    description: 'Audit or apply post-merge comment cleanup.',
  },
  {
    id: 'authoring-owner-provenance',
    scriptName: 'idd:authoring-owner-provenance',
    binName: 'idd-authoring-owner-provenance',
    entryPath: 'scripts/authoring-owner-provenance.mjs',
    vendoredCommand: 'node scripts/authoring-owner-provenance.mjs',
    description:
      "Compare a live issue body sha256 against that same issue's own trusted mode=acquire authoring-owner marker digest (defer-source auto-release provenance check).",
  },
  {
    id: 'authoring-set-members',
    scriptName: 'idd:authoring-set-members',
    binName: 'idd-authoring-set-members',
    entryPath: 'scripts/authoring-set-members.mjs',
    vendoredCommand: 'node scripts/authoring-set-members.mjs',
    description:
      'List issues whose unedited trusted authoring-owner markers carry one exact set, and exit non-zero when that listing does not finish.',
  },
  {
    id: 'auto-decision-records',
    scriptName: 'idd:auto-decision-records',
    binName: 'idd-auto-decision-records',
    entryPath: 'scripts/auto-decision-records.mjs',
    vendoredCommand: 'node scripts/auto-decision-records.mjs',
    description:
      'Read trusted auto-decision confirmation counts, records, and links as JSON.',
  },
  {
    id: 'branch-conflict-state',
    scriptName: 'idd:branch-conflict-state',
    binName: 'idd-branch-conflict-state',
    entryPath: 'scripts/branch-conflict-state.mjs',
    vendoredCommand: 'node scripts/branch-conflict-state.mjs',
    description:
      'Collect read-only branch conflict and synchronization state evidence for a PR.',
    contractPaths: ['schemas/branch-conflict-state.schema.json'],
  },
  {
    id: 'branch-name',
    scriptName: 'idd:branch-name',
    binName: 'idd-branch-name',
    entryPath: 'scripts/branch-name.mjs',
    vendoredCommand: 'node scripts/branch-name.mjs',
    description:
      'Compute the canonical A5(e) issue/<number>-<slug> branch name from an issue number and title.',
  },
  {
    id: 'ci-wait-policy',
    scriptName: 'idd:ci-wait-policy',
    binName: 'idd-ci-wait-policy',
    entryPath: 'scripts/ci-wait-policy.mjs',
    vendoredCommand: 'node scripts/ci-wait-policy.mjs',
    description:
      'Resolve shared ciWait defaults and deterministic rerun-budget decisions.',
    contractPaths: ['schemas/policy.schema.json'],
  },
  {
    id: 'ci-wait-state',
    scriptName: 'idd:ci-wait-state',
    binName: 'idd-ci-wait-state',
    entryPath: 'scripts/ci-wait-state.mjs',
    vendoredCommand: 'node scripts/ci-wait-state.mjs',
    description:
      'Collect a read-only D-phase CI snapshot: per-check status keyed by (checkName, workflowName), the live headRefOid, and a required-checks rollup.',
  },
  {
    id: 'claim-approval-gate',
    scriptName: 'idd:claim-approval-gate',
    binName: 'idd-claim-approval-gate',
    entryPath: 'scripts/claim-approval-gate.mjs',
    vendoredCommand: 'node scripts/claim-approval-gate.mjs',
    description:
      'Evaluate the A5(a) issue-author approval gate against issue state.',
  },
  {
    id: 'claim-issue',
    scriptName: 'idd:claim-issue',
    binName: 'idd-claim-issue',
    entryPath: 'scripts/claim-issue.mjs',
    vendoredCommand: 'node scripts/claim-issue.mjs',
    description:
      'Dry run of the five A5 claim pre-checks for one issue (read-only; reports whether a claim may start).',
  },
  {
    id: 'claim-lock',
    scriptName: 'idd:claim-lock',
    binName: 'idd-claim-lock',
    entryPath: 'scripts/claim-lock.mjs',
    vendoredCommand: 'node scripts/claim-lock.mjs',
    description:
      'Acquire, reacquire, or inspect a worktree-local same-machine claim lock.',
  },
  {
    id: 'claimed-push',
    scriptName: 'idd:claimed-push',
    binName: 'idd-claimed-push',
    entryPath: 'scripts/claimed-push.mjs',
    vendoredCommand: 'node scripts/claimed-push.mjs',
    description:
      'Push the claimed branch to origin only after seven steps pass in order: the claim assert, the worktree location, the scope check (audit-authored-issue on the issue body and on the paths the branch changed), the plan check (a branch not yet on origin needs a trusted plan comment via --plan-comment), the configured pre-push gate, a second claim assert, and the push (dry run unless --apply; the dry run runs the first three).',
  },
  {
    id: 'clone-lock',
    scriptName: 'idd:clone-lock',
    binName: 'idd-clone-lock',
    entryPath: 'scripts/clone-lock.mjs',
    vendoredCommand: 'node scripts/clone-lock.mjs',
    description:
      'Serialize a git worktree add/remove or fetch against the shared primary clone across concurrent sessions.',
  },
  {
    id: 'critique-delegate',
    scriptName: 'idd:critique-delegate',
    binName: 'idd-critique-delegate',
    entryPath: 'scripts/idd-critique-delegate.mjs',
    vendoredCommand: 'node scripts/idd-critique-delegate.mjs',
    description:
      'Resolve the effective C1 critiqueLoop.delegate (repository-local, then user-global).',
  },
  {
    id: 'critique-telemetry-hook',
    scriptName: 'idd:critique-telemetry-hook',
    binName: 'idd-critique-telemetry-hook',
    entryPath: 'scripts/idd-critique-telemetry-hook.mjs',
    vendoredCommand: 'node scripts/idd-critique-telemetry-hook.mjs',
    description:
      'Resolve the effective C-phase critiqueLoop.telemetryHook and, with --invoke, fire-and-forget invoke it.',
  },
  {
    id: 'delete-remote-branch',
    scriptName: 'idd:delete-remote-branch',
    binName: 'idd-delete-remote-branch',
    entryPath: 'scripts/delete-remote-branch.mjs',
    vendoredCommand: 'node scripts/delete-remote-branch.mjs',
    description:
      'Delete a verified merged-PR branch with an expected-SHA lease and post-delete confirmation.',
  },
  {
    id: 'discover-orphan-filter',
    scriptName: 'idd:discover-orphan-filter',
    binName: 'idd-discover-orphan-filter',
    entryPath: 'scripts/discover-orphan-filter.mjs',
    vendoredCommand: 'node scripts/discover-orphan-filter.mjs',
    description:
      'Classify open issues into orphan candidates and filtered buckets.',
  },
  {
    id: 'discover-readiness-check',
    scriptName: 'idd:discover-readiness-check',
    binName: 'idd-discover-readiness-check',
    entryPath: 'scripts/discover-readiness-check.mjs',
    vendoredCommand: 'node scripts/discover-readiness-check.mjs',
    description:
      'Collect read-only A3 readiness filtering evidence for candidate issues.',
  },
  {
    id: 'discover-roadmap-graph',
    scriptName: 'idd:discover-roadmap-graph',
    binName: 'idd-discover-roadmap-graph',
    entryPath: 'scripts/discover-roadmap-graph.mjs',
    vendoredCommand: 'node scripts/discover-roadmap-graph.mjs',
    description: 'Collect read-only A1.5/A2 recursive roadmap graph evidence.',
  },
  {
    id: 'discover-shared-file-overlap',
    scriptName: 'idd:discover-shared-file-overlap',
    binName: 'idd-discover-shared-file-overlap',
    entryPath: 'scripts/discover-shared-file-overlap.mjs',
    vendoredCommand: 'node scripts/discover-shared-file-overlap.mjs',
    description:
      'Flag high-contention shared-file overlap between candidate issues and actively-claimed / open-PR work.',
  },
  {
    id: 'discover-viability-gate',
    scriptName: 'idd:discover-viability-gate',
    binName: 'idd-discover-viability-gate',
    entryPath: 'scripts/discover-viability-gate.mjs',
    vendoredCommand: 'node scripts/discover-viability-gate.mjs',
    description:
      'Collect read-only A4 viability filtering evidence for candidate issues.',
  },
  {
    id: 'disposition-non-review-notices',
    scriptName: 'idd:disposition-non-review-notices',
    binName: 'idd-disposition-non-review-notices',
    entryPath: 'scripts/disposition-non-review-notices.mjs',
    vendoredCommand: 'node scripts/disposition-non-review-notices.mjs',
    description:
      'Detect advisory non-review notices on a PR and emit or post their canonical E6 dispositions.',
    contractPaths: ['schemas/disposition-non-review-notices.schema.json'],
  },
  {
    id: 'doctor',
    scriptName: 'idd:doctor',
    binName: 'idd-doctor',
    entryPath: 'scripts/idd-doctor.mjs',
    vendoredCommand: 'node scripts/idd-doctor.mjs',
    description:
      'Run IDD onboarding drift checks against the local repository.',
  },
  {
    id: 'e10-recurrence',
    scriptName: 'idd:e10-recurrence',
    binName: 'idd-e10-recurrence',
    entryPath: 'scripts/e10-recurrence.mjs',
    vendoredCommand: 'node scripts/e10-recurrence.mjs',
    description:
      'Count E10 same-family recurrence from finding fingerprints and print the e11, continue, defer, or hold verdict. Read-only.',
  },
  {
    id: 'effective-config',
    scriptName: 'idd:effective-config',
    binName: 'idd-effective-config',
    entryPath: 'scripts/idd-effective-config.mjs',
    vendoredCommand: 'node scripts/idd-effective-config.mjs',
    description:
      'Print the effective local layered policy as JSON, with the layer each value came from, the selected user-global override, and layering diagnostics; or, with --trusted-auto-decide, the trusted-base auto-decide verdict for every class, read from GitHub. Read-only.',
  },
  {
    id: 'emit-marker',
    scriptName: 'idd:emit-marker',
    binName: 'idd-emit-marker',
    entryPath: 'scripts/emit-marker.mjs',
    vendoredCommand: 'node scripts/emit-marker.mjs',
    description:
      'Emit a per-cycle claimed-by / review-watermark / review-baseline marker body (emit-only, no network write).',
  },
  {
    id: 'external-check-waiver',
    scriptName: 'idd:external-check-waiver',
    binName: 'idd-external-check-waiver',
    entryPath: 'scripts/external-check-waiver.mjs',
    vendoredCommand: 'node scripts/external-check-waiver.mjs',
    description:
      'Dry-run or apply a maintainer-authorized external-check waiver comment for an active PR claim.',
  },
  {
    id: 'f4-worktree-branch-cleanup',
    scriptName: 'idd:f4-worktree-branch-cleanup',
    binName: 'idd-f4-worktree-branch-cleanup',
    entryPath: 'scripts/f4-worktree-branch-cleanup.mjs',
    vendoredCommand: 'node scripts/f4-worktree-branch-cleanup.mjs',
    description:
      'Run F4 steps 4 to 6 (fast-forward, worktree and branch removal, remote branch) behind the head proof; dry-run by default.',
  },
  {
    id: 'force-handoff',
    scriptName: 'idd:force-handoff',
    binName: 'idd-force-handoff',
    entryPath: 'scripts/force-handoff.mjs',
    vendoredCommand: 'node scripts/force-handoff.mjs',
    description:
      'Interactive TTY-only operator facade for forced handoff: issue → optional PR → y/N confirmation.',
  },
  {
    id: 'forced-handoff-marker',
    scriptName: 'idd:forced-handoff-marker',
    binName: 'idd-forced-handoff-marker',
    entryPath: 'scripts/forced-handoff-marker.mjs',
    vendoredCommand: 'node scripts/forced-handoff-marker.mjs',
    description:
      'Render a maintainer-approved forced-handoff marker body for an active claim.',
    contractPaths: ['schemas/forced-handoff-marker.schema.json'],
  },
  {
    id: 'helper-bundle-manifest',
    scriptName: 'idd:helper-bundle-manifest',
    binName: 'idd-helper-bundle-manifest',
    entryPath: 'scripts/helper-runtime-manifest.mjs',
    vendoredCommand: 'node scripts/helper-runtime-manifest.mjs',
    description:
      'Print the canonical helper bundle import plan for each runtime profile.',
  },
  {
    id: 'issue-authoring-delegate',
    scriptName: 'idd:issue-authoring-delegate',
    binName: 'idd-issue-authoring-delegate',
    entryPath: 'scripts/idd-issue-authoring-delegate.mjs',
    vendoredCommand: 'node scripts/idd-issue-authoring-delegate.mjs',
    description:
      'Resolve the effective issueAuthoring.adversarialReview delegate and repository-local wait ceiling.',
  },
  {
    id: 'live-status-digest',
    scriptName: 'idd:live-status-digest',
    binName: 'idd-live-status-digest',
    entryPath: 'scripts/live-status-digest.mjs',
    vendoredCommand: 'node scripts/live-status-digest.mjs',
    description: 'Render or apply the optional live status digest.',
  },
  {
    id: 'load-gate',
    scriptName: 'idd:load-gate',
    binName: 'idd-load-gate',
    entryPath: 'scripts/idd-load-gate.mjs',
    vendoredCommand: 'node scripts/idd-load-gate.mjs',
    description:
      'Wait until the one-minute load average is below a limit before a heavy step; exits 3 at the timeout while the load stays at or above it.',
  },
  {
    id: 'local-admission',
    scriptName: 'idd:local-admission',
    binName: 'idd-local-admission',
    entryPath: 'scripts/idd-local-admission.mjs',
    vendoredCommand: 'node scripts/idd-local-admission.mjs',
    description:
      'Run one command under host-local admission (flock or a shared pueue group), with policy read from localExec.admission; refuses before starting when the policy is invalid.',
  },
  {
    id: 'local-validation-evidence',
    scriptName: 'idd:local-validation-evidence',
    binName: 'idd-local-validation-evidence',
    entryPath: 'scripts/local-validation-evidence.mjs',
    vendoredCommand: 'node scripts/local-validation-evidence.mjs',
    description:
      'Resolve or record HEAD-pinned local validation evidence for the pre-merge-readiness report during an Actions outage.',
    contractPaths: ['schemas/local-validation-evidence.schema.json'],
  },
  {
    id: 'local-worktree-recovery',
    scriptName: 'idd:local-worktree-recovery',
    binName: 'idd-local-worktree-recovery',
    entryPath: 'scripts/local-worktree-recovery.mjs',
    vendoredCommand: 'node scripts/local-worktree-recovery.mjs',
    description:
      "Consolidate docs/idd-resume-detail.md's §LWR (Local Worktree Recovery) steps 1 (confirm), 3 (preserve), and 4 (remove) into one invocation.",
  },
  {
    id: 'merge-execute',
    scriptName: 'idd:merge-execute',
    binName: 'idd-merge-execute',
    entryPath: 'scripts/idd-merge-execute.mjs',
    vendoredCommand: 'node scripts/idd-merge-execute.mjs',
    description:
      'Evaluate the F3 merge gate (dry-run) and execute the bound merge with --apply.',
    contractPaths: ['schemas/idd-merge-execute.schema.json'],
  },
  {
    id: 'minimize-superseded-markers',
    scriptName: 'idd:minimize-superseded-markers',
    binName: 'idd-minimize-superseded-markers',
    entryPath: 'scripts/minimize-superseded-markers.mjs',
    vendoredCommand: 'node scripts/minimize-superseded-markers.mjs',
    description:
      'Minimize superseded claim-chain or resolved review markers as OUTDATED/RESOLVED, gated by trusted marker author.',
  },
  {
    id: 'phase-id-resolver',
    scriptName: 'idd:phase-id-resolver',
    binName: 'idd-phase-id-resolver',
    entryPath: 'scripts/phase-id-resolver.mjs',
    vendoredCommand: 'node scripts/phase-id-resolver.mjs',
    description: 'Resolve canonical phase IDs with legacy alias compatibility.',
  },
  {
    id: 'post-idd-marker',
    scriptName: 'idd:post-idd-marker',
    binName: 'idd-post-idd-marker',
    entryPath: 'scripts/post-idd-marker.mjs',
    vendoredCommand: 'node scripts/post-idd-marker.mjs',
    description:
      'Render and POST a canonical IDD operational marker (claim / unclaim / watermark / baseline / advisory / advisory-recovery) via the reliable JSON path.',
    contractPaths: ['schemas/post-idd-marker.schema.json'],
  },
  {
    id: 'pre-merge-readiness',
    scriptName: 'idd:pre-merge-readiness',
    binName: 'idd-pre-merge-readiness',
    entryPath: 'scripts/pre-merge-readiness.mjs',
    vendoredCommand: 'node scripts/pre-merge-readiness.mjs',
    description: 'Collect read-only F2/F3 merge-gate evidence.',
    contractPaths: ['schemas/pre-merge-readiness.schema.json'],
  },
  {
    id: 'provider-health',
    scriptName: 'idd:provider-health',
    binName: 'idd-provider-health',
    entryPath: 'scripts/provider-health.mjs',
    vendoredCommand: 'node scripts/provider-health.mjs',
    description:
      'Read-only, cross-pull-request healthy/degraded/unavailable/unknown verdict for advisory-review and ci-actions.',
    contractPaths: ['schemas/provider-health.schema.json'],
  },
  {
    id: 'provider-outage-declaration',
    scriptName: 'idd:provider-outage-declaration',
    binName: 'idd-provider-outage-declaration',
    entryPath: 'scripts/provider-outage-declaration.mjs',
    vendoredCommand: 'node scripts/provider-outage-declaration.mjs',
    description:
      'Resolve a repository-scoped outage-relief declaration and evaluate or record its per-pull-request relief.',
    contractPaths: ['schemas/provider-outage-declaration.schema.json'],
  },
  {
    id: 'provider-outage-park',
    scriptName: 'idd:provider-outage-park',
    binName: 'idd-provider-outage-park',
    entryPath: 'scripts/provider-outage-park.mjs',
    vendoredCommand: 'node scripts/provider-outage-park.mjs',
    description:
      'Read-only list of parked pull requests, or (--park) post a park marker for one blocked solely by an unavailable provider service.',
    contractPaths: ['schemas/provider-outage-park.schema.json'],
  },
  {
    id: 'provisional-decision',
    scriptName: 'idd:provisional-decision',
    binName: 'idd-provisional-decision',
    entryPath: 'scripts/provisional-decision-command.mjs',
    vendoredCommand: 'node scripts/provisional-decision-command.mjs',
    description:
      'Plan, apply, or reconcile one provisional decision. Dry run by default; --apply appends the record or the completion label. Exits 0 for none, 2 for reconcile (a usage error also exits 2; read stdout and stderr to tell them apart), 3 for recovery-hold, and 4 for fix-input.',
  },
  {
    id: 'publish-authoring-hold',
    scriptName: 'idd:publish-authoring-hold',
    binName: 'idd-publish-authoring-hold',
    entryPath: 'scripts/publish-authoring-hold.mjs',
    vendoredCommand: 'node scripts/publish-authoring-hold.mjs',
    description:
      'Create one drafted issue under the issue-authoring hold (an orphan, or a draft carrier), running the New-issue ownership steps of the authoring contract in order (dry run unless --apply).',
  },
  {
    id: 'pull-request-draft-state',
    scriptName: 'idd:pull-request-draft-state',
    binName: 'idd-pull-request-draft-state',
    entryPath: 'scripts/pull-request-draft-state-execute.mjs',
    vendoredCommand: 'node scripts/pull-request-draft-state-execute.mjs',
    description:
      'Move one open pull request between draft and ready-for-review through the #4908 transition core (dry run by default; --apply sends one transition and verifies it with a fresh read).',
  },
  {
    id: 'release-tag',
    scriptName: 'idd:release-tag',
    binName: 'idd-release-tag',
    entryPath: 'scripts/release-tag.mjs',
    vendoredCommand: 'node scripts/release-tag.mjs',
    description:
      'Create or verify the signed annotated release tag for a merged version bump (dry-run by default).',
  },
  {
    id: 'rerun-advisory-convergence',
    scriptName: 'idd:rerun-advisory-convergence',
    binName: 'idd-rerun-advisory-convergence',
    entryPath: 'scripts/rerun-advisory-convergence.mjs',
    vendoredCommand: 'node scripts/rerun-advisory-convergence.mjs',
    description:
      'Read-only: diagnose every idd-advisory-convergence check-run instance for a PR HEAD and print the ordered gh run rerun recovery plan.',
  },
  {
    id: 'resolve-review-thread',
    scriptName: 'idd:resolve-review-thread',
    binName: 'idd-resolve-review-thread',
    entryPath: 'scripts/resolve-review-thread.mjs',
    vendoredCommand: 'node scripts/resolve-review-thread.mjs',
    description:
      'Post the E13 reply and resolve the owning review thread in one invocation (dry-run by default; --apply mutates).',
    contractPaths: ['schemas/resolve-review-thread.schema.json'],
  },
  {
    id: 'resume-claim-routing',
    scriptName: 'idd:resume-claim-routing',
    binName: 'idd-resume-claim-routing',
    entryPath: 'scripts/resume-claim-routing.mjs',
    vendoredCommand: 'node scripts/resume-claim-routing.mjs',
    description:
      'Evaluate Resume Step 1 claim routing outcomes from claim marker history.',
  },
  {
    id: 'resume-route-selection',
    scriptName: 'idd:resume-route-selection',
    binName: 'idd-resume-route-selection',
    entryPath: 'scripts/resume-route-selection.mjs',
    vendoredCommand: 'node scripts/resume-route-selection.mjs',
    description:
      'Evaluate Resume Step 3 route selection from PR, CI, and review state.',
  },
  {
    id: 'review-activity-snapshot',
    scriptName: 'idd:review-activity-snapshot',
    binName: 'idd-review-activity-snapshot',
    entryPath: 'scripts/review-activity-snapshot.mjs',
    vendoredCommand: 'node scripts/review-activity-snapshot.mjs',
    description: 'Collect read-only review activity and CI snapshot evidence.',
  },
  {
    id: 'review-comment-origin',
    scriptName: 'idd:review-comment-origin',
    binName: 'idd-review-comment-origin',
    entryPath: 'scripts/review-comment-origin.mjs',
    vendoredCommand: 'node scripts/review-comment-origin.mjs',
    description:
      'Classify review-thread comments as IDD-originated or ordinary human chatter.',
  },
  {
    id: 'review-defer-bundle',
    scriptName: 'idd:review-defer-bundle',
    binName: 'idd-review-defer-bundle',
    entryPath: 'scripts/review-defer-bundle.mjs',
    vendoredCommand: 'node scripts/review-defer-bundle.mjs',
    description:
      "Render and lint the follow-up issue body for one review pass's deferred findings; network-free, it never creates an issue.",
    contractPaths: [],
  },
  {
    id: 'review-disposition-verify',
    scriptName: 'idd:review-disposition-verify',
    binName: 'idd-review-disposition-verify',
    entryPath: 'scripts/review-disposition-verify.mjs',
    vendoredCommand: 'node scripts/review-disposition-verify.mjs',
    description:
      'Verify disposition marker presence on review items for E7 meta-check.',
  },
  {
    id: 'roadmap-audit-execute',
    scriptName: 'idd:roadmap-audit-execute',
    binName: 'idd-roadmap-audit-execute',
    entryPath: 'scripts/idd-roadmap-audit-execute.mjs',
    vendoredCommand: 'node scripts/idd-roadmap-audit-execute.mjs',
    description:
      'Evaluate the A1.5 roadmap completion audit (dry-run) and, with --apply, post the evidence comment, close the roadmap, and release the claim.',
    contractPaths: ['schemas/idd-roadmap-audit-execute.schema.json'],
  },
  {
    id: 'select-desynced-index',
    scriptName: 'idd:select-desynced-index',
    binName: 'idd-select-desynced-index',
    entryPath: 'scripts/select-desynced-index.mjs',
    vendoredCommand: 'node scripts/select-desynced-index.mjs',
    description:
      'Compute the deterministic A4 Step 2 concurrent-selection desync band index for a session token and band size.',
  },
  {
    id: 'stalled-session-quiet-check',
    scriptName: 'idd:stalled-session-quiet-check',
    binName: 'idd-stalled-session-quiet-check',
    entryPath: 'scripts/stalled-session-quiet-check.mjs',
    vendoredCommand: 'node scripts/stalled-session-quiet-check.mjs',
    description: 'Detect quiet windows for Resume/S2 stalled-session recovery.',
    contractPaths: ['schemas/stalled-session-quiet-check.schema.json'],
  },
  {
    id: 'suggest-untrusted-labelers',
    scriptName: 'idd:suggest-untrusted-labelers',
    binName: 'idd-suggest-untrusted-labelers',
    entryPath: 'scripts/idd-suggest-untrusted-labelers.mjs',
    vendoredCommand: 'node scripts/idd-suggest-untrusted-labelers.mjs',
    description:
      'Sweep GET /repos/{owner}/{repo}/issues/events to completion and report distinct bot logins that produced a labeled event, with a count each (read-only).',
  },
  {
    id: 'suitability-close-execute',
    scriptName: 'idd:suitability-close-execute',
    binName: 'idd-suitability-close-execute',
    entryPath: 'scripts/suitability-close-execute.mjs',
    vendoredCommand: 'node scripts/suitability-close-execute.mjs',
    description:
      'Evaluate the #1485 gated A4.5 high-confidence duplicate/superseded close (dry-run) and, with --apply, post the evidence comment, close the issue, and release the suitability-close coordination claim.',
  },
  {
    id: 'suitability-triage',
    scriptName: 'idd:suitability-triage',
    binName: 'idd-suitability-triage',
    entryPath: 'scripts/suitability-triage.mjs',
    vendoredCommand: 'node scripts/suitability-triage.mjs',
    description:
      'Evaluate A4.5 suitability checks and map deterministic outcomes.',
  },
  {
    id: 'sweep-authoring-markers',
    scriptName: 'idd:sweep-authoring-markers',
    binName: 'idd-sweep-authoring-markers',
    entryPath: 'scripts/sweep-authoring-markers.mjs',
    vendoredCommand: 'node scripts/sweep-authoring-markers.mjs',
    description:
      'Fetch-driven hide-on-supersede sweep for authoring-owner / authoring-publication-intent markers: fetches one or more issues via GraphQL, classifies and filters superseded candidates, and minimizes them via minimize-superseded-markers.mjs.',
  },
  {
    id: 'trial-merge-audit',
    scriptName: 'idd:trial-merge-audit',
    binName: 'idd-trial-merge-audit',
    entryPath: 'scripts/trial-merge-audit.mjs',
    vendoredCommand: 'node scripts/trial-merge-audit.mjs',
    description:
      'Run a push-free trial merge of a PR head and the base tip and report verification evidence.',
    contractPaths: ['schemas/trial-merge-audit.schema.json'],
  },
  {
    id: 'worker-budget',
    scriptName: 'idd:worker-budget',
    binName: 'idd-worker-budget',
    entryPath: 'scripts/idd-worker-budget.mjs',
    vendoredCommand: 'node scripts/idd-worker-budget.mjs',
    description:
      'Calculate how many workers one orchestrator session may start from its cap, host load, memory, API quota, harness limit, and startable candidates.',
  },
  {
    id: 'worker-report',
    scriptName: 'idd:worker-report',
    binName: 'idd-worker-report',
    entryPath: 'scripts/idd-worker-report.mjs',
    vendoredCommand: 'node scripts/idd-worker-report.mjs',
    description:
      "Validate and append a worker's final report to the local per-user store, or summarize that store; nothing is posted to GitHub.",
    contractPaths: ['schemas/worker-report.schema.json'],
  },
];

/**
 * Resolve the invocation string for one helper command under one
 * `helperRuntime.profile`, so a helper-emitted remediation hint (for
 * example idd-doctor's post-merge-cleanup-backlog warning) never
 * hard-codes a single profile's command form. Mirrors
 * `buildProfileCatalog`'s per-profile command mapping for a single helper
 * id instead of building the full multi-helper catalog, so callers that
 * only need one command avoid the catalog's package-manager
 * detection / vendored-file filesystem walk.
 *
 * Returns `null` for `instructions-only` (no runnable command exists),
 * an unrecognized helper `id`, or an unrecognized `profile` -- callers
 * fall back to a documentation pointer alone in all three cases.
 */
export function resolveHelperCommandForProfile({
  helperId,
  profile,
  packageSpec = '',
  launcher = 'npx',
}: {
  helperId: string;
  profile: string;
  packageSpec?: string;
  launcher?: HelperLauncher;
}): string | null {
  const command = HELPER_COMMANDS.find((entry) => entry.id === helperId);
  if (!command) {
    return null;
  }
  switch (profile) {
    case 'vendored-node':
      return command.vendoredCommand;
    case 'package-manager':
      // The bare bin name -- matches `buildProfileCatalog`'s own
      // `package-manager` `commands` value, not a `<manager> run
      // <scriptName>` form: argument forwarding after `run` differs
      // across managers (npm requires a literal `--` before flags; pnpm
      // and yarn do not), so a manager-agnostic emitted string would be
      // wrong for at least one manager, which is worse than the bug this
      // resolver exists to fix.
      return command.binName;
    case 'user-global':
      // The operator's global install puts each bin on PATH, so the bare
      // bin name is the invocation for user-global exactly as it is for
      // package-manager (no repository-local node_modules is involved).
      return command.binName;
    case 'ephemeral-npx':
      return ephemeralLauncherCommand(
        launcher,
        normalizePackageSpec(packageSpec),
        command.binName,
      );
    default:
      return null;
  }
}

/**
 * Lowest pnpm major the `pnpm dlx --package <git-hosted spec>` acceptance
 * runs covered (#3830): the codeload runs on the merge commit of #3829
 * passed on pnpm 10, 11 and 12. Older majors were not tested, so the floor
 * does not go below 10.
 */
export const PNPM_DLX_MIN_MAJOR = 10;

/** Upper bound on the `pnpm --version` probe, so a hung binary cannot stall the manifest. */
const PNPM_PROBE_TIMEOUT_MS = 5_000;

export type HelperLauncher = 'npx' | 'pnpm-dlx';

export interface LauncherResolution {
  configured: string | null;
  resolved: HelperLauncher;
  reason: string;
}

/**
 * Resolve the configured ephemeral-npx launcher (#3830). `auto` picks
 * `pnpm-dlx` only when the target pnpm major is at least
 * PNPM_DLX_MIN_MAJOR; an unset value keeps `npx`, the historical form.
 */
export function resolveLauncher(
  configured: string | undefined,
  pnpmMajor: number | null,
): LauncherResolution {
  if (configured === undefined || configured === '') {
    return {
      configured: null,
      resolved: 'npx',
      reason: 'no launcher is configured; npx is the default',
    };
  }
  if (configured === 'npx' || configured === 'pnpm-dlx') {
    return {
      configured,
      resolved: configured,
      reason: `launcher ${configured} is set explicitly`,
    };
  }
  if (configured === 'auto') {
    if (pnpmMajor === null) {
      return {
        configured,
        resolved: 'npx',
        reason: 'auto: the pnpm version could not be detected, so npx is used',
      };
    }
    if (pnpmMajor >= PNPM_DLX_MIN_MAJOR) {
      return {
        configured,
        resolved: 'pnpm-dlx',
        reason: `auto: pnpm ${pnpmMajor} is at least ${PNPM_DLX_MIN_MAJOR}`,
      };
    }
    return {
      configured,
      resolved: 'npx',
      reason: `auto: pnpm ${pnpmMajor} is below ${PNPM_DLX_MIN_MAJOR}, so npx is used`,
    };
  }
  return {
    configured,
    resolved: 'npx',
    reason: `unsupported launcher ${JSON.stringify(configured)}; npx is used`,
  };
}

/**
 * Injectable probe: run `pnpm --version` in `cwd` and return its standard
 * output, throwing on any failure (#3830).
 */
export type PnpmVersionProbe = (cwd: string, timeoutMs: number) => string;

/**
 * The real probe. It runs without a shell, as the #3830 decision records: a
 * pnpm installed as a `.cmd` shim on native Windows cannot be spawned that
 * way, so the probe fails there and `auto` resolves to `npx`.
 */
function defaultPnpmVersionProbe(cwd: string, timeoutMs: number): string {
  return execFileSync('pnpm', ['--version'], {
    cwd,
    encoding: 'utf8',
    timeout: timeoutMs,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * The pnpm major that `pnpm --version` reports in `cwd`, the target root.
 * Returns `null` on any failure (missing binary, timeout, non-zero exit,
 * unparseable output) and never throws (#3830).
 */
export function detectPnpmMajor({
  probe = defaultPnpmVersionProbe,
  cwd,
  timeoutMs = PNPM_PROBE_TIMEOUT_MS,
}: {
  probe?: PnpmVersionProbe;
  cwd: string;
  timeoutMs?: number;
}): number | null {
  try {
    const match = /^\s*(\d+)/.exec(probe(cwd, timeoutMs));
    return match ? Number(match[1]) : null;
  } catch {
    return null;
  }
}

function ephemeralLauncherCommand(
  launcher: HelperLauncher,
  packageSpec: string,
  binName: string,
): string {
  return launcher === 'pnpm-dlx'
    ? `pnpm dlx --package ${packageSpec} ${binName}`
    : `npx --yes --package ${packageSpec} ${binName}`;
}

/**
 * Bin names of every helper this build ships, in HELPER_COMMANDS order. The
 * user-global doctor check resolves exactly this set over PATH, so the bin
 * list is never maintained a second time.
 */
export function listHelperBinNames(): string[] {
  return HELPER_COMMANDS.map((command) => command.binName);
}

// Flag-spec keys stay the dashed literal on purpose (never bare keys like
// `profile:`): tests/flag-name-matrix.test.mts scans this file's *compiled*
// .mjs source text for quoted flag literals such as the --profile spec key
// below. See cli-args.mts's module header for the full invariant.
//
// Declared here, above the import.meta.main trigger below, rather than
// alongside parseArgs further down: the trigger calls parseArgs()
// synchronously at module-evaluation time, and a `const` declared after
// that point is still in the temporal dead zone when the trigger fires.
const HELPER_RUNTIME_MANIFEST_FLAG_SPEC = {
  '--help': { type: 'boolean', short: 'h' },
  '--profile': { type: 'string' },
  '--from-profile': { type: 'string' },
  '--package-manager': { type: 'string' },
  '--package-spec': { type: 'string' },
  '--launcher': { type: 'string' },
  '--target-root': { type: 'string' },
} as const;

if (import.meta.main) {
  if (isHelperErrorEnvelopeEnabled()) {
    runHelperCli('helper-runtime-manifest', main);
  } else {
    applyHelperCliOutcomeWhenDisabled(main());
  }
}

function main(): HelperCliResult {
  const args = parseArgs(process.argv.slice(2));

  if (args.help) {
    printHelp();
    return 0;
  }

  const manifest = buildHelperRuntimeManifest({
    profile: args.profile,
    fromProfile: args.fromProfile,
    packageManager: args.packageManager,
    packageSpec: args.packageSpec,
    targetRoot: args.targetRoot,
    launcher: args.launcher,
  });

  process.stdout.write(`${JSON.stringify(manifest, null, 2)}\n`);
  return 0;
}

/**
 * Resolve `targetRoot`'s configured `helperRuntime.packageSpec`
 * (idd-skill#1731), so `buildHelperRuntimeManifest` can reflect a
 * repository-pinned tarball/mirror in its `ephemeral-npx` (and
 * `package-manager`) command catalog even when the caller passes no
 * explicit `--package-spec`. Returns `''` (meaning: fall back to
 * `DEFAULT_PACKAGE_SPEC`) when no candidate config file exists, the first
 * present one is not valid JSON, `helperRuntime` is absent/invalid, or no
 * `packageSpec` is configured -- the same fail-closed default as an
 * unrecognized `helperRuntime.profile`.
 */
function resolveConfiguredPackageSpec(targetRoot: string): string {
  for (const file of LIVE_CONFIG_CANDIDATE_FILES) {
    const absolutePath = resolve(targetRoot, file);
    if (!existsSync(absolutePath)) {
      continue;
    }
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(absolutePath, 'utf8'));
    } catch {
      return '';
    }
    const helperRuntime = inspectHelperRuntimeConfig(config);
    return helperRuntime.status === 'ok'
      ? (helperRuntime.packageSpec ?? '')
      : '';
  }
  return '';
}

/**
 * Resolve `targetRoot`s configured `helperRuntime.launcher` (#3830) with the
 * same fail-closed rules as resolveConfiguredPackageSpec. Returns `""` when
 * unset or invalid.
 */
function resolveConfiguredLauncher(targetRoot: string): string {
  for (const file of LIVE_CONFIG_CANDIDATE_FILES) {
    const absolutePath = resolve(targetRoot, file);
    if (!existsSync(absolutePath)) {
      continue;
    }
    let config: unknown;
    try {
      config = JSON.parse(readFileSync(absolutePath, 'utf8'));
    } catch {
      return '';
    }
    const helperRuntime = inspectHelperRuntimeConfig(config);
    return helperRuntime.status === 'ok' ? (helperRuntime.launcher ?? '') : '';
  }
  return '';
}

/**
 * Validate a `--launcher` value (#3830). An absent value (`undefined`) passes
 * through. Any other value must be one of the three launchers, so an explicit
 * empty string is a usage error, the same as an unsupported `--profile`.
 */
function normalizeLauncher(launcher: string | undefined): string | undefined {
  if (launcher === undefined || HELPER_RUNTIME_LAUNCHERS.has(launcher)) {
    return launcher;
  }
  throw markCliUsageError(new Error(`unsupported launcher: ${launcher}`));
}

export function buildHelperRuntimeManifest({
  profile = '',
  fromProfile = '',
  packageManager = '',
  packageSpec = '',
  targetRoot = process.cwd(),
  launcher,
  probe,
}: {
  profile?: string;
  fromProfile?: string;
  packageManager?: string;
  packageSpec?: string;
  targetRoot?: string;
  launcher?: string;
  probe?: PnpmVersionProbe;
} = {}) {
  const packageRoot = PACKAGE_ROOT;
  const packageMetadata = resolveSourcePackageMetadata(packageRoot);
  const normalizedProfile = normalizeProfile(profile);
  const normalizedFromProfile = normalizeOptionalProfile(fromProfile);
  const normalizedTargetRoot = targetRoot || process.cwd();
  // Precedence: explicit --launcher > configured helperRuntime.launcher >
  // unset (npx). The pnpm probe runs only when `auto` could change the
  // output, that is when the ephemeral-npx entry is emitted (no --profile,
  // or --profile ephemeral-npx).
  const configuredLauncher =
    normalizeLauncher(launcher) ??
    resolveConfiguredLauncher(normalizedTargetRoot);
  const emitsEphemeral =
    normalizedProfile === '' || normalizedProfile === 'ephemeral-npx';
  const pnpmMajor =
    configuredLauncher === 'auto' && emitsEphemeral
      ? detectPnpmMajor({
          probe,
          cwd: normalizedTargetRoot,
          timeoutMs: PNPM_PROBE_TIMEOUT_MS,
        })
      : null;
  const launcherResolution = resolveLauncher(
    configuredLauncher || undefined,
    pnpmMajor,
  );
  // Precedence: explicit --package-spec > configured helperRuntime.packageSpec
  // > DEFAULT_PACKAGE_SPEC (idd-skill#1731). normalizePackageSpec's own `||
  // DEFAULT_PACKAGE_SPEC` fallback is unchanged; this only widens what feeds
  // its left-hand side before that fallback applies.
  const normalizedPackageSpec = normalizePackageSpec(
    packageSpec || resolveConfiguredPackageSpec(normalizedTargetRoot),
  );
  const recommendation = recommendHelperRuntimeProfile(normalizedTargetRoot);
  const normalizedPackageManager = normalizePackageManager(
    packageManager || detectPackageManager(normalizedTargetRoot),
    normalizedProfile,
  );
  const managedFiles = collectVendoredFiles(packageRoot);
  const commandCatalog = buildCommandCatalog();
  const profileCatalog = buildProfileCatalog({
    packageMetadata,
    managedFiles,
    packageManager: normalizedPackageManager,
    packageSpec: normalizedPackageSpec,
    launcherResolution,
    yarnFlavor: detectYarnFlavor(normalizedTargetRoot),
  });

  const selectedProfiles: Record<string, ProfileEntry> = normalizedProfile
    ? { [normalizedProfile]: profileCatalog[normalizedProfile] }
    : profileCatalog;

  const runningBuild: RunningBuildDisclosure = {
    version: packageMetadata.version,
    commandListScope: 'running-build',
  };

  return {
    version: 1,
    sourceRepository: packageMetadata.repository,
    packageName: packageMetadata.name,
    packageSpec: normalizedPackageSpec,
    packageSpecPinHint: PACKAGE_SPEC_PIN_HINT,
    nodeEngines: packageMetadata.nodeEngines,
    packageManager: normalizedPackageManager,
    // commandCatalog above always reflects this running build's own
    // HELPER_COMMANDS, never the --package-spec target -- runningBuild
    // discloses that scope machine-readably, plus this build's own
    // version, independent of --profile (idd-skill#1923).
    runningBuild,
    recommendation,
    availableProfiles: [...PROFILE_NAMES],
    commandCatalog,
    packageManagerOnlyHelpers: PACKAGE_MANAGER_ONLY_HELPERS,
    profiles: selectedProfiles,
    switching:
      normalizedProfile && normalizedFromProfile
        ? buildSwitchPlan({
            fromProfile: normalizedFromProfile,
            toProfile: normalizedProfile,
            profileCatalog,
          })
        : null,
  };
}

export function collectVendoredFiles(
  packageRoot = PACKAGE_ROOT,
): ManagedFile[] {
  const queue = HELPER_COMMANDS.map((command) => command.entryPath).map(
    (entryPath) => resolve(packageRoot, entryPath),
  );
  const visited = new Set<string>();
  const managedFiles = new Set<string>();

  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || visited.has(current)) {
      continue;
    }
    visited.add(current);
    const currentPath = relativePath(packageRoot, current);
    managedFiles.add(currentPath);
    for (const extraFile of EXTRA_RUNTIME_FILES.get(currentPath) ?? []) {
      managedFiles.add(
        relativePath(packageRoot, resolve(packageRoot, extraFile)),
      );
    }

    const dependencies = findHelperSourceDependencies(
      readFileSync(current, 'utf8'),
    );
    // A dependency outside the package root would become a `../` managed
    // path that onboarding joins to its source and target roots, so it is
    // skipped here, as the closure walk skips it (issue #4917).
    for (const specifier of dependencies.imports) {
      const dependency = resolveRelativeImport(current, specifier);
      if (!dependency || !isInsidePackageRoot(packageRoot, dependency)) {
        continue;
      }
      queue.push(dependency);
    }
    for (const delegation of dependencies.delegated) {
      const delegated = resolveDelegatedEntry(current, delegation);
      if (
        delegated &&
        isInsidePackageRoot(packageRoot, delegated) &&
        statIfPresent(delegated)?.isFile()
      ) {
        queue.push(delegated);
      }
    }
  }

  for (const command of HELPER_COMMANDS) {
    for (const contractPath of command.contractPaths ?? []) {
      managedFiles.add(
        relativePath(packageRoot, resolve(packageRoot, contractPath)),
      );
    }
  }

  return [...managedFiles].sort().map((targetPath) => ({
    sourcePath: targetPath,
    targetPath,
  }));
}

interface HelperEntryClosureOptions {
  packageRoot?: string;
  extraRuntimeFiles?: ReadonlyMap<string, readonly string[]>;
}

function walkHelperEntryClosure(
  entryPath: string,
  options: HelperEntryClosureOptions,
  requireResolvableImports: boolean,
): string[] {
  const packageRoot = resolve(options.packageRoot ?? PACKAGE_ROOT);
  const extraRuntimeFiles = options.extraRuntimeFiles ?? EXTRA_RUNTIME_FILES;
  const entry = requirePackageFile(packageRoot, entryPath, 'entry path');
  const queue = [entry];
  const visited = new Set<string>();
  const closure = new Set<string>();

  while (queue.length > 0) {
    const current = queue.pop();
    if (!current || visited.has(current)) {
      continue;
    }
    visited.add(current);
    const currentPath = relativePath(packageRoot, current);
    closure.add(currentPath);

    for (const dataPath of extraRuntimeFiles.get(currentPath) ?? []) {
      const dataFile = requirePackageFile(
        packageRoot,
        dataPath,
        `extra runtime file for ${currentPath}`,
      );
      closure.add(relativePath(packageRoot, dataFile));
    }

    const dependencies = findHelperSourceDependencies(
      readFileSync(current, 'utf8'),
    );
    for (const specifier of dependencies.imports) {
      const dependency = resolveRelativeImport(current, specifier);
      if (!dependency) {
        if (requireResolvableImports) {
          throw new Error(
            `relative import ${specifier} from ${currentPath} does not resolve to a file`,
          );
        }
        continue;
      }
      if (!isInsidePackageRoot(packageRoot, dependency)) {
        continue;
      }
      const dependencyStat = statIfPresent(dependency);
      if (!dependencyStat?.isFile()) {
        if (requireResolvableImports) {
          throw new Error(
            `relative import ${specifier} from ${currentPath} is not a regular file`,
          );
        }
        continue;
      }
      queue.push(dependency);
    }
    if (requireResolvableImports && dependencies.unresolvedDelegations > 0) {
      throw new Error(
        `${currentPath} uses runHelper in a way that does not name one script (a call without one string literal argument, an alias or a value passed on, or runHelper from a module other than run-helper), so the script it runs cannot be resolved; this wrapper is not supported`,
      );
    }
    for (const delegation of dependencies.delegated) {
      const delegated = resolveDelegatedEntry(current, delegation);
      const problem = !delegated
        ? 'does not resolve to a file'
        : !isInsidePackageRoot(packageRoot, delegated)
          ? 'resolves outside the package root'
          : !statIfPresent(delegated)?.isFile()
            ? 'is not a regular file'
            : null;
      if (problem !== null) {
        if (requireResolvableImports) {
          throw new Error(
            `delegated helper ${delegation.path} run by ${currentPath} ${problem}`,
          );
        }
        continue;
      }
      queue.push(delegated);
    }
  }

  return [...closure].sort((left, right) =>
    Buffer.compare(Buffer.from(left, 'utf8'), Buffer.from(right, 'utf8')),
  );
}

// audit:ignore-dead-export: issue #4703 will call this helper.
export function resolveHelperEntryClosure(
  entryPath: string,
  options: HelperEntryClosureOptions = {},
): string[] {
  return walkHelperEntryClosure(entryPath, options, false);
}

// audit:ignore-dead-export: issue #4703 validates prepared helper inputs.
export function assertHelperEntryClosureResolvable(
  entryPath: string,
  options: HelperEntryClosureOptions = {},
): void {
  walkHelperEntryClosure(entryPath, options, true);
}

// audit:ignore-dead-export: issue #4703 will call this helper.
export function readHelperExtraRuntimeFiles(
  packageRoot: string,
): Map<string, string[]> {
  const resolvedRoot = resolve(packageRoot);
  const sourcePath = requirePackageFile(
    resolvedRoot,
    'src/scripts/helper-runtime-manifest.mts',
    'helper runtime manifest source',
  );
  const source = readFileSync(sourcePath, 'utf8');
  const locatorIndex = findExtraRuntimeFilesInitializer(source);
  if (locatorIndex < 0) {
    throw new Error('EXTRA_RUNTIME_FILES initializer was not found');
  }

  const openingBracket =
    locatorIndex + EXTRA_RUNTIME_FILES_INITIALIZER_LOCATOR.length - 1;
  const tokens = scanExtraRuntimeFilesInitializer(source, openingBracket);
  const entries = parseExtraRuntimeFilesInitializer(tokens);
  const result = new Map<string, string[]>();

  for (const [entryPath, dataPaths] of entries) {
    const canonicalEntryPath = relativePath(
      resolvedRoot,
      requirePackageFile(resolvedRoot, entryPath, 'EXTRA_RUNTIME_FILES entry'),
    );
    const canonicalDataPaths = dataPaths.map((dataPath) =>
      relativePath(
        resolvedRoot,
        requirePackageFile(
          resolvedRoot,
          dataPath,
          `EXTRA_RUNTIME_FILES data file for ${entryPath}`,
        ),
      ),
    );
    if (result.has(canonicalEntryPath)) {
      throw new Error(
        `EXTRA_RUNTIME_FILES entry is duplicated after path normalization: ${canonicalEntryPath}`,
      );
    }
    result.set(canonicalEntryPath, canonicalDataPaths);
  }

  return result;
}

export function detectPackageManager(root = process.cwd()): string {
  return collectHelperRuntimeEvidence(root).detectedPackageManager;
}

export function collectHelperRuntimeEvidence(
  root = process.cwd(),
): RuntimeEvidence {
  const packageJsonPath = resolve(root, 'package.json');
  let declaredPackageManager = '';
  let hasPackageJson = false;
  if (existsSync(packageJsonPath)) {
    hasPackageJson = true;
    try {
      const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
        packageManager?: unknown;
      };
      const declared = String(packageJson.packageManager ?? '');
      for (const manager of PACKAGE_MANAGERS) {
        if (declared.startsWith(`${manager}@`)) {
          declaredPackageManager = manager;
          break;
        }
      }
    } catch {
      // Ignore parse errors here and fall back to lockfile detection.
    }
  }

  const lockfileMatches = [
    { filename: 'pnpm-lock.yaml', manager: 'pnpm' },
    { filename: 'package-lock.json', manager: 'npm' },
    { filename: 'npm-shrinkwrap.json', manager: 'npm' },
    { filename: 'yarn.lock', manager: 'yarn' },
  ].filter(({ filename }) => existsSync(resolve(root, filename)));
  // Count distinct managers, not matching files: package-lock.json and
  // npm-shrinkwrap.json together are one npm signal (issue #4720).
  const lockfileManagers = new Set(
    lockfileMatches.map(({ manager }) => manager),
  );
  const detectedPackageManager =
    declaredPackageManager ||
    (lockfileManagers.size === 1 ? lockfileMatches[0].manager : '');

  return {
    hasPackageJson,
    declaredPackageManager,
    lockfileMatches,
    detectedPackageManager,
    packageJsonOnly:
      hasPackageJson && !declaredPackageManager && lockfileMatches.length === 0,
    ambiguousPackageManager:
      !declaredPackageManager && lockfileManagers.size > 1,
  };
}

export function recommendHelperRuntimeProfile(
  root = process.cwd(),
): Recommendation {
  const evidence = collectHelperRuntimeEvidence(root);
  if (evidence.detectedPackageManager) {
    return {
      profile: 'package-manager',
      packageManager: evidence.detectedPackageManager,
      reason: evidence.declaredPackageManager
        ? 'Detected supported packageManager metadata.'
        : 'Detected exactly one supported package manager from lockfile evidence.',
      evidence,
    };
  }

  if (evidence.ambiguousPackageManager) {
    return {
      profile: 'vendored-node',
      packageManager: '',
      reason:
        'Multiple supported package-manager signals were detected; do not guess an install path. Prefer vendored-node before ephemeral-npx when helper support is still desired.',
      evidence,
    };
  }

  let reason = 'No supported package-manager evidence was detected.';
  if (evidence.packageJsonOnly) {
    reason =
      'package.json alone is not enough evidence to assume npm, another package manager, or a real Node.js helper path.';
  }

  return {
    profile: 'instructions-only',
    packageManager: '',
    reason: `${reason} Keep instructions-only unless separate repository evidence confirms a real Node.js helper path; if helper support is still desired then, prefer vendored-node before ephemeral-npx.`,
    evidence,
  };
}

/**
 * The catalog of every cataloged helper command, independent of
 * `--profile` (unlike `managedFiles`/`collectVendoredFiles`, which only
 * the `vendored-node` profile populates). A pure map over the static
 * `HELPER_COMMANDS` table — no filesystem walk — so a caller that only
 * needs `{id, entryPath, ...}` (for example `idd-onboard.mts`'s
 * `--verify` helper-load check, issue #3238) can read it without paying
 * for `collectVendoredFiles`'s heavier import-graph walk.
 */
export function buildCommandCatalog(): {
  id: string;
  scriptName: string;
  binName: string;
  entryPath: string;
  vendoredCommand: string;
  description: string;
  contractPaths: string[];
}[] {
  return HELPER_COMMANDS.map((command) => ({
    id: command.id,
    scriptName: command.scriptName,
    binName: command.binName,
    entryPath: command.entryPath,
    vendoredCommand: command.vendoredCommand,
    description: command.description,
    contractPaths: command.contractPaths ?? [],
  }));
}

export function resolveSourcePackageMetadata(
  packageRoot = PACKAGE_ROOT,
): PackageMetadata {
  const fallback: PackageMetadata = {
    name: PACKAGE_NAME,
    repository: SOURCE_REPOSITORY,
    nodeEngines: 'unknown',
    version: PACKAGE_VERSION_FALLBACK,
  };
  const packageJsonPath = resolve(packageRoot, 'package.json');
  if (!existsSync(packageJsonPath)) {
    return fallback;
  }

  try {
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
      name?: unknown;
      repository?: unknown;
      engines?: { node?: unknown };
      version?: unknown;
    };
    if (packageJson.name !== PACKAGE_NAME) {
      return fallback;
    }
    return {
      name: PACKAGE_NAME,
      repository: normalizeRepository(packageJson.repository),
      nodeEngines:
        typeof packageJson.engines?.node === 'string'
          ? packageJson.engines.node
          : 'unknown',
      version: normalizePackageVersion(packageJson.version),
    };
  } catch {
    return fallback;
  }
}

// A non-string version (e.g. an object, if package.json were malformed)
// must fall back rather than stringify to a misleading value like
// "[object Object]" -- the exact silently-wrong-output class idd-skill#1923
// exists to fix (idd-skill#1947 review finding).
function normalizePackageVersion(version: unknown): string {
  return typeof version === 'string' && version
    ? version
    : PACKAGE_VERSION_FALLBACK;
}

function normalizeRepository(repository: unknown): string {
  if (typeof repository === 'string' && repository) {
    return repository;
  }
  if (
    repository &&
    typeof repository === 'object' &&
    typeof (repository as { url?: unknown }).url === 'string' &&
    (repository as { url: string }).url
  ) {
    return (repository as { url: string }).url;
  }
  return SOURCE_REPOSITORY;
}

function buildProfileCatalog({
  packageMetadata,
  managedFiles,
  packageManager,
  packageSpec,
  yarnFlavor,
  launcherResolution,
}: {
  packageMetadata: PackageMetadata;
  managedFiles: ManagedFile[];
  packageManager: string;
  packageSpec: string;
  yarnFlavor: YarnFlavor;
  launcherResolution: LauncherResolution;
}): Record<string, ProfileEntry> {
  const packageManagerScripts = Object.fromEntries(
    HELPER_COMMANDS.map((command) => [command.scriptName, command.binName]),
  );
  const userGlobalUnavailableReason = userGlobalInstallUnavailableReason(
    packageManager,
    yarnFlavor,
  );
  const vendoredCommands = Object.fromEntries(
    HELPER_COMMANDS.map((command) => [
      command.scriptName,
      command.vendoredCommand,
    ]),
  );
  const ephemeralCommands = Object.fromEntries(
    HELPER_COMMANDS.map((command) => [
      command.scriptName,
      ephemeralLauncherCommand(
        launcherResolution.resolved,
        packageSpec,
        command.binName,
      ),
    ]),
  );

  return {
    'package-manager': {
      profile: 'package-manager',
      description:
        "Install the helper bundle through the repository's existing package manager and invoke helper bins through package.json scripts.",
      packageManager,
      installCommand: packageManager
        ? buildPackageManagerInstallCommand(packageManager, packageSpec)
        : '',
      managedDependencies: {
        devDependencies: {
          [packageMetadata.name]: packageSpec,
        },
      },
      managedPackageJsonScripts: packageManagerScripts,
      managedFiles: [],
      commands: packageManagerScripts,
      notes: [
        "Use the repository's existing package manager instead of assuming pnpm.",
        PACKAGE_SPEC_PIN_HINT,
      ],
    },
    'vendored-node': {
      profile: 'vendored-node',
      description:
        'Copy the helper bundle into the target repository and invoke helpers through local node scripts.',
      packageManager: '',
      installCommand: '',
      managedDependencies: {
        devDependencies: {},
      },
      managedPackageJsonScripts: {},
      managedFiles,
      commands: vendoredCommands,
      notes: [
        'Copy the listed files into matching paths in the target repository.',
        'The managed file list is derived from the helper entrypoint import graph to avoid hand-maintained drift.',
        "Append the recommendedGitattributes lines to the adopter's .gitattributes so the vendored bundle is marked linguist-vendored (dropped from language statistics and de-prioritized in code search).",
      ],
      recommendedGitattributes: managedFiles.map(
        (file) => `${file.targetPath} linguist-vendored`,
      ),
    },
    'ephemeral-npx': {
      profile: 'ephemeral-npx',
      description:
        launcherResolution.resolved === 'pnpm-dlx'
          ? 'Resolve helper commands one-shot through pnpm dlx without copying files into the repository.'
          : 'Resolve helper commands one-shot through npx without copying files into the repository.',
      packageManager: '',
      installCommand: '',
      managedDependencies: {
        devDependencies: {},
      },
      managedPackageJsonScripts: {},
      managedFiles: [],
      commands: ephemeralCommands,
      notes: [
        launcherResolution.resolved === 'pnpm-dlx'
          ? 'This profile requires Node.js and pnpm 10 or later with pnpm dlx available at execution time.'
          : 'This profile requires Node.js and npm with npx available at execution time.',
        PACKAGE_SPEC_PIN_HINT,
      ],
      launcher: launcherResolution,
    },
    'user-global': {
      profile: 'user-global',
      description:
        'Install the helper bins once per operator with a global package-manager install, so every repository resolves them from PATH without copying files or adding a dependency.',
      packageManager,
      installCommand: buildUserGlobalInstallCommand(
        packageManager,
        packageSpec,
        yarnFlavor,
      ),
      uninstallCommand: buildUserGlobalUninstallCommand(
        packageManager,
        yarnFlavor,
      ),
      ...(userGlobalUnavailableReason
        ? { installUnavailableReason: userGlobalUnavailableReason }
        : {}),
      managedDependencies: {
        devDependencies: {},
      },
      managedPackageJsonScripts: {},
      managedFiles: [],
      commands: packageManagerScripts,
      notes: [
        'Nothing is written to the target repository: the global install lives outside it, and each helper bin resolves from PATH.',
        'Run the install command once per operator machine; re-run it after changing helperRuntime.packageSpec.',
        PACKAGE_SPEC_PIN_HINT,
      ],
    },
    'instructions-only': {
      profile: 'instructions-only',
      description:
        'Keep the portable Markdown workflow only and omit helper dependencies entirely.',
      packageManager: '',
      installCommand: '',
      managedDependencies: {
        devDependencies: {},
      },
      managedPackageJsonScripts: {},
      managedFiles: [],
      commands: {},
      notes: [
        'No helper files, helper package dependencies, or helper wrapper scripts are required.',
      ],
    },
  };
}

function buildSwitchPlan({
  fromProfile,
  toProfile,
  profileCatalog,
}: {
  fromProfile: string;
  toProfile: string;
  profileCatalog: Record<string, ProfileEntry>;
}) {
  const from = profileCatalog[fromProfile];
  const to = profileCatalog[toProfile];
  return {
    fromProfile,
    toProfile,
    removeFiles: subtractPaths(from.managedFiles, to.managedFiles),
    addFiles: subtractPaths(to.managedFiles, from.managedFiles),
    removePackageJsonScripts: Object.keys(from.managedPackageJsonScripts)
      .filter((name) => !(name in to.managedPackageJsonScripts))
      .sort(),
    addPackageJsonScripts: Object.fromEntries(
      Object.entries(to.managedPackageJsonScripts)
        .filter(
          ([name, command]) => from.managedPackageJsonScripts[name] !== command,
        )
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
    removeDevDependencies: Object.keys(from.managedDependencies.devDependencies)
      .filter((name) => !(name in to.managedDependencies.devDependencies))
      .sort(),
    addDevDependencies: Object.fromEntries(
      Object.entries(to.managedDependencies.devDependencies)
        .filter(
          ([name, spec]) =>
            from.managedDependencies.devDependencies[name] !== spec,
        )
        .sort(([left], [right]) => left.localeCompare(right)),
    ),
    // Only a switch that leaves user-global leaves an operator-level install
    // behind, so the removal commands are emitted only for that transition. A
    // no-op switch (user-global to user-global) removes nothing, and other
    // switches keep their existing output shape.
    ...(fromProfile === 'user-global' && toProfile !== 'user-global'
      ? { removeGlobalInstallCommands: USER_GLOBAL_UNINSTALL_COMMANDS }
      : {}),
  };
}

function subtractPaths(
  leftFiles: ManagedFile[],
  rightFiles: ManagedFile[],
): string[] {
  const right = new Set(rightFiles.map((file) => file.targetPath));
  return leftFiles
    .filter((file) => !right.has(file.targetPath))
    .map((file) => file.targetPath)
    .sort();
}

function buildPackageManagerInstallCommand(
  packageManager: string,
  packageSpec: string,
): string {
  if (packageManager === 'npm') {
    return `npm install --save-dev ${packageSpec}`;
  }
  if (packageManager === 'pnpm') {
    return `pnpm add -D ${packageSpec}`;
  }
  if (packageManager === 'yarn') {
    return `yarn add --dev ${packageSpec}`;
  }
  throw new Error(`unsupported package manager: ${packageManager}`);
}

/**
 * Reads the target repository's Yarn flavor. Berry is declared by a
 * `packageManager` pin to yarn@2 or later, or by a `.yarnrc.yml` at the root
 * (a Berry-only config file). A `package.json` that exists but is not valid
 * JSON is "unknown", not "classic", so an ambiguous repository never receives
 * a Yarn Classic install command (fail closed).
 */
function detectYarnFlavor(root: string): YarnFlavor {
  if (existsSync(resolve(root, '.yarnrc.yml'))) {
    return 'berry';
  }
  const packageJsonPath = resolve(root, 'package.json');
  if (!existsSync(packageJsonPath)) {
    return 'classic';
  }
  let packageManagerPin: unknown;
  try {
    packageManagerPin = (
      JSON.parse(readFileSync(packageJsonPath, 'utf8')) as {
        packageManager?: unknown;
      }
    ).packageManager;
  } catch {
    return 'unknown';
  }
  const match = /^yarn@(\d+)/u.exec(
    typeof packageManagerPin === 'string' ? packageManagerPin : '',
  );
  if (match === null) {
    return 'classic';
  }
  return Number(match[1]) >= 2 ? 'berry' : 'classic';
}

function buildUserGlobalInstallCommand(
  packageManager: string,
  packageSpec: string,
  yarnFlavor: YarnFlavor,
): string {
  if (packageManager === 'npm') {
    return `npm install -g ${packageSpec}`;
  }
  if (packageManager === 'pnpm') {
    return `pnpm add -g ${packageSpec}`;
  }
  if (packageManager === 'yarn' && yarnFlavor === 'classic') {
    return `yarn global add ${packageSpec}`;
  }
  return '';
}

function buildUserGlobalUninstallCommand(
  packageManager: string,
  yarnFlavor: YarnFlavor,
): string {
  if (packageManager === 'npm') {
    return `npm uninstall -g ${PACKAGE_NAME}`;
  }
  if (packageManager === 'pnpm') {
    return `pnpm remove -g ${PACKAGE_NAME}`;
  }
  if (packageManager === 'yarn' && yarnFlavor === 'classic') {
    return `yarn global remove ${PACKAGE_NAME}`;
  }
  return '';
}

function userGlobalInstallUnavailableReason(
  packageManager: string,
  yarnFlavor: YarnFlavor,
): string | undefined {
  if (!packageManager) {
    return 'No package manager was given or detected for the target repository; pass --package-manager <npm|pnpm|yarn> to emit the global install command.';
  }
  if (packageManager === 'yarn' && yarnFlavor === 'berry') {
    return 'Yarn Berry (2 or later) has no global install, so the user-global profile is unsupported for this repository; use npm, pnpm, or Yarn Classic for the operator install.';
  }
  if (packageManager === 'yarn' && yarnFlavor === 'unknown') {
    return "The target repository's package.json is not valid JSON, so its Yarn flavor cannot be determined and no global install command is emitted.";
  }
  return undefined;
}

function parseArgs(argv: string[]): ManifestArgs {
  const { values, help } = parseCliArgs(
    argv,
    HELPER_RUNTIME_MANIFEST_FLAG_SPEC,
  );
  return {
    help,
    profile: (values.profile as string | undefined) ?? '',
    launcher: values.launcher as string | undefined,
    fromProfile: (values['from-profile'] as string | undefined) ?? '',
    packageManager: (values['package-manager'] as string | undefined) ?? '',
    packageSpec: (values['package-spec'] as string | undefined) ?? '',
    targetRoot: (values['target-root'] as string | undefined) ?? '',
  };
}

function printHelp(): void {
  process.stdout.write(`usage: node scripts/helper-runtime-manifest.mjs [options]

Options:
  --profile <package-manager|vendored-node|ephemeral-npx|instructions-only|user-global>
  --from-profile <package-manager|vendored-node|ephemeral-npx|instructions-only|user-global>
  --package-manager <npm|pnpm|yarn>
  --launcher <auto|npx|pnpm-dlx>
                        ephemeral-npx only: the command launcher. auto picks
                        pnpm dlx on pnpm 10 or later (#3830).
  --package-spec <npm-spec-or-tarball-url>
                        Affects package-spec-derived output only (each
                        profile's composed install/invocation strings, the
                        managed dependency pin, the echoed packageSpec
                        value); never changes commandCatalog, which always
                        reflects this running build regardless of profile
                        or package-spec (see "runningBuild" in the JSON
                        output).
  --target-root <path>
  --help
`);
}

function normalizePackageSpec(packageSpec: string): string {
  return packageSpec || DEFAULT_PACKAGE_SPEC;
}

function normalizeProfile(profile: string): string {
  if (!profile) {
    return '';
  }
  if (!PROFILE_NAMES.includes(profile)) {
    throw markCliUsageError(new Error(`unsupported profile: ${profile}`));
  }
  return profile;
}

function normalizeOptionalProfile(profile: string): string {
  if (!profile) {
    return '';
  }
  return normalizeProfile(profile);
}

function normalizePackageManager(
  packageManager: string,
  profile: string,
): string {
  if (!packageManager) {
    if (profile === 'package-manager') {
      throw markCliUsageError(
        new Error(
          'package-manager profile requires --package-manager <npm|pnpm|yarn> or a detectable package manager in --target-root',
        ),
      );
    }
    return '';
  }
  if (!PACKAGE_MANAGERS.includes(packageManager)) {
    throw markCliUsageError(
      new Error(`unsupported package manager: ${packageManager}`),
    );
  }
  return packageManager;
}

interface ExtraRuntimeFilesToken {
  type: 'open' | 'close' | 'comma' | 'string';
  value?: string;
}

function findExtraRuntimeFilesInitializer(source: string): number {
  let index = 0;
  while (index < source.length) {
    if (source.startsWith('//', index)) {
      index = skipLineComment(source, index);
      continue;
    }
    if (source.startsWith('/*', index)) {
      const close = source.indexOf('*/', index + 2);
      if (close < 0) {
        return -1;
      }
      index = close + 2;
      continue;
    }
    const character = source[index];
    if (character === "'" || character === '"' || character === '`') {
      index = skipSourceString(source, index);
      continue;
    }
    if (source.startsWith(EXTRA_RUNTIME_FILES_INITIALIZER_LOCATOR, index)) {
      return index;
    }
    index += 1;
  }
  return -1;
}

function skipLineComment(source: string, start: number): number {
  let index = start + 2;
  while (
    index < source.length &&
    source[index] !== '\n' &&
    source[index] !== '\r'
  ) {
    index += 1;
  }
  return index;
}

function skipSourceString(source: string, start: number): number {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    if (source[index] === '\\') {
      index += 2;
      continue;
    }
    if (source[index] === quote) {
      return index + 1;
    }
    index += 1;
  }
  return source.length;
}

function scanExtraRuntimeFilesInitializer(
  source: string,
  openingBracket: number,
): ExtraRuntimeFilesToken[] {
  const tokens: ExtraRuntimeFilesToken[] = [];
  let depth = 0;
  let index = openingBracket;

  while (index < source.length) {
    const character = source[index];
    if (/\s/.test(character)) {
      index += 1;
      continue;
    }
    if (source.startsWith('//', index)) {
      index = skipLineComment(source, index);
      continue;
    }
    if (character === "'" || character === '"') {
      const literal = readExtraRuntimeString(source, index);
      tokens.push({ type: 'string', value: literal.value });
      index = literal.nextIndex;
      continue;
    }
    if (character === '[') {
      depth += 1;
      tokens.push({ type: 'open' });
      index += 1;
      continue;
    }
    if (character === ']') {
      depth -= 1;
      tokens.push({ type: 'close' });
      index += 1;
      if (depth === 0) {
        return tokens;
      }
      if (depth < 0) {
        throw new Error('EXTRA_RUNTIME_FILES initializer has an unexpected ]');
      }
      continue;
    }
    if (character === ',') {
      tokens.push({ type: 'comma' });
      index += 1;
      continue;
    }
    throw new Error(
      `EXTRA_RUNTIME_FILES initializer has an unsupported lexeme at ${index}`,
    );
  }

  throw new Error('EXTRA_RUNTIME_FILES initializer array is not closed');
}

function readExtraRuntimeString(
  source: string,
  start: number,
): { value: string; nextIndex: number } {
  const quote = source[start];
  let value = '';
  let index = start + 1;

  while (index < source.length) {
    const character = source[index];
    if (character === quote) {
      return { value, nextIndex: index + 1 };
    }
    if (
      character === '\n' ||
      character === '\r' ||
      character === '\u2028' ||
      character === '\u2029'
    ) {
      throw new Error(`EXTRA_RUNTIME_FILES string is not closed at ${start}`);
    }
    if (character !== '\\') {
      value += character;
      index += 1;
      continue;
    }

    index += 1;
    const escaped = source[index];
    if (escaped === undefined) {
      break;
    }
    if (escaped === '\n') {
      index += 1;
      continue;
    }
    if (escaped === '\r') {
      index += source[index + 1] === '\n' ? 2 : 1;
      continue;
    }
    if (escaped === 'x') {
      const digits = source.slice(index + 1, index + 3);
      if (!/^[\da-fA-F]{2}$/.test(digits)) {
        throw new Error(
          `EXTRA_RUNTIME_FILES has an invalid hex escape at ${index - 1}`,
        );
      }
      value += String.fromCharCode(Number.parseInt(digits, 16));
      index += 3;
      continue;
    }
    if (escaped === 'u') {
      if (source[index + 1] === '{') {
        const close = source.indexOf('}', index + 2);
        const digits = close < 0 ? '' : source.slice(index + 2, close);
        const codePoint = Number.parseInt(digits, 16);
        if (
          close < 0 ||
          !/^[\da-fA-F]{1,6}$/.test(digits) ||
          codePoint > 0x10ffff
        ) {
          throw new Error(
            `EXTRA_RUNTIME_FILES has an invalid Unicode escape at ${index - 1}`,
          );
        }
        value += String.fromCodePoint(codePoint);
        index = close + 1;
        continue;
      }
      const digits = source.slice(index + 1, index + 5);
      if (!/^[\da-fA-F]{4}$/.test(digits)) {
        throw new Error(
          `EXTRA_RUNTIME_FILES has an invalid Unicode escape at ${index - 1}`,
        );
      }
      value += String.fromCharCode(Number.parseInt(digits, 16));
      index += 5;
      continue;
    }
    if (escaped === '0' && /\d/.test(source[index + 1] ?? '')) {
      throw new Error(
        `EXTRA_RUNTIME_FILES has an invalid numeric escape at ${index - 1}`,
      );
    }
    const simpleEscapes: Record<string, string> = {
      '0': '\0',
      b: '\b',
      f: '\f',
      n: '\n',
      r: '\r',
      t: '\t',
      v: '\v',
    };
    value += simpleEscapes[escaped] ?? escaped;
    index += 1;
  }

  throw new Error(`EXTRA_RUNTIME_FILES string is not closed at ${start}`);
}

function parseExtraRuntimeFilesInitializer(
  tokens: ExtraRuntimeFilesToken[],
): Map<string, string[]> {
  let index = 0;
  const take = (
    type: ExtraRuntimeFilesToken['type'],
  ): ExtraRuntimeFilesToken => {
    const token = tokens[index];
    if (!token || token.type !== type) {
      throw new Error(`EXTRA_RUNTIME_FILES initializer expected ${type}`);
    }
    index += 1;
    return token;
  };
  const peek = (): ExtraRuntimeFilesToken | undefined => tokens[index];
  const result = new Map<string, string[]>();

  take('open');
  while (peek()?.type !== 'close') {
    take('open');
    const entryPath = take('string').value;
    if (entryPath === undefined) {
      throw new Error('EXTRA_RUNTIME_FILES entry path is missing');
    }
    take('comma');
    take('open');

    const dataPaths: string[] = [];
    while (peek()?.type === 'string') {
      const dataPath = take('string').value;
      if (dataPath === undefined) {
        throw new Error(
          `EXTRA_RUNTIME_FILES data file is missing for ${entryPath}`,
        );
      }
      dataPaths.push(dataPath);
      if (peek()?.type !== 'comma') {
        break;
      }
      take('comma');
      if (peek()?.type === 'close') {
        break;
      }
    }

    take('close');
    if (peek()?.type === 'comma') {
      take('comma');
    }
    take('close');

    if (result.has(entryPath)) {
      throw new Error(`EXTRA_RUNTIME_FILES entry is duplicated: ${entryPath}`);
    }
    result.set(entryPath, dataPaths);

    if (peek()?.type === 'comma') {
      take('comma');
      if (peek()?.type === 'close') {
        break;
      }
    } else if (peek()?.type !== 'close') {
      throw new Error('EXTRA_RUNTIME_FILES entries must be comma-separated');
    }
  }
  take('close');
  if (index !== tokens.length) {
    throw new Error('EXTRA_RUNTIME_FILES initializer has trailing tokens');
  }
  return result;
}

function requirePackageFile(
  packageRoot: string,
  packagePath: string,
  description: string,
): string {
  if (
    typeof packagePath !== 'string' ||
    packagePath.length === 0 ||
    packagePath.includes('\\') ||
    isAbsolute(packagePath)
  ) {
    throw new Error(`${description} must be a slash-separated relative path`);
  }
  const resolvedPath = resolve(packageRoot, packagePath);
  if (!isInsidePackageRoot(packageRoot, resolvedPath)) {
    throw new Error(
      `${description} resolves outside the package root: ${packagePath}`,
    );
  }
  const fileStat = statIfPresent(resolvedPath);
  if (!fileStat?.isFile()) {
    throw new Error(
      `${description} is missing or is not a regular file: ${packagePath}`,
    );
  }
  return resolvedPath;
}

function isInsidePackageRoot(packageRoot: string, targetPath: string): boolean {
  const relativeTarget = relative(packageRoot, targetPath);
  return !isAbsolute(relativeTarget) && relativeTarget.split(sep)[0] !== '..';
}

function statIfPresent(filePath: string) {
  try {
    return statSync(filePath);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return undefined;
    }
    throw error;
  }
}

// The helper closure scanner (issue #4917). A regular expression over the raw
// source took import-like text inside a quoted string for a real import, and
// skipped every template literal, so it missed `${import('./x.mjs')}`. The
// tokenizer below keeps comments, quoted strings, template text, and regular
// expression literals out of the code tokens, and tokenizes the code inside
// each `${...}` substitution. A `/` starts a regular expression only where an
// expression cannot end, which is the usual heuristic for code without a
// parser: after a keyword that is not a property name, after a punctuator
// other than an expression end, and after the `)` of an `if`, `for`, `while`,
// or `with` head or the `}` of a block. The strict closure check over every
// catalog entry and bin wrapper in tests/helper-runtime-manifest.test.mts
// guards it against this repository.
//
// A name right after `.` that follows another name carries `chainStart`, the
// index of the first name of that dotted name, so each property segment of
// `a.b.c` points at `a` (issue #4989).
type SourceToken =
  | { type: 'name'; value: string; operator?: boolean; chainStart?: number }
  | { type: 'string'; value: string }
  | { type: 'punct'; value: string; regexAfter?: boolean; openIndex?: number }
  | { type: 'template'; value: 'head' | 'middle' | 'tail' }
  | { type: 'literal' };

function isIdentifierPart(character: string | undefined): boolean {
  return (
    character !== undefined &&
    (/[A-Za-z0-9_$]/.test(character) || character.charCodeAt(0) > 0x7f)
  );
}

function readQuotedString(
  source: string,
  start: number,
): { value: string; nextIndex: number } {
  const quote = source[start];
  let index = start + 1;
  while (index < source.length) {
    const character = source[index];
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (character === quote) {
      return { value: source.slice(start + 1, index), nextIndex: index + 1 };
    }
    if (character === '\n' || character === '\r') {
      break;
    }
    index += 1;
  }
  return { value: source.slice(start + 1, index), nextIndex: index };
}

/** The index after a regular expression literal, or -1 when `/` starts none. */
function scanRegexLiteral(source: string, start: number): number {
  let index = start + 1;
  let inClass = false;
  while (index < source.length) {
    const character = source[index];
    if (character === '\n' || character === '\r') {
      return -1;
    }
    if (character === '\\') {
      index += 2;
      continue;
    }
    if (inClass) {
      if (character === ']') inClass = false;
    } else if (character === '[') {
      inClass = true;
    } else if (character === '/') {
      index += 1;
      while (isIdentifierPart(source[index])) index += 1;
      return index;
    }
    index += 1;
  }
  return -1;
}

function tokenizeJavaScript(source: string): SourceToken[] {
  const tokens: SourceToken[] = [];
  // What each open `{` started: a statement block, the body of a function
  // or class expression (`body`, which ends an expression), an expression
  // (an object literal), or a `${` template substitution.
  const braces: ('block' | 'body' | 'expression' | 'substitution')[] = [];
  // Each open `(`: whether it is the head of an `if`, `for`, `while`, or
  // `with` (`control`), whether it is a `for` head, whether that head has
  // already met its `of` operator, and the index of its own token.
  const parens: {
    control: boolean;
    forHead: boolean;
    sawOf: boolean;
    openIndex: number;
  }[] = [];
  let index = source.startsWith('#!') ? skipLineComment(source, 0) : 0;

  // A keyword right after `.` is a property name, as in `object.return`.
  const lastKeyword = (): string | null => {
    const last = tokens.at(-1);
    return last?.type === 'name' && !isPunct(tokens.at(-2), '.')
      ? last.value
      : null;
  };

  const regexAllowed = (): boolean => {
    const last = tokens.at(-1);
    if (last === undefined) return true;
    if (last.type === 'name') {
      const keyword = lastKeyword();
      if (keyword === 'of') return last.operator === true;
      return keyword !== null && REGEX_AFTER_KEYWORDS.has(keyword);
    }
    if (last.type === 'punct') {
      return (
        last.regexAfter === true || !EXPRESSION_END_PUNCTUATORS.has(last.value)
      );
    }
    if (last.type === 'template') return last.value !== 'tail';
    return false;
  };

  // A `{` opens a block after a statement boundary, a `)`, an arrow, or a
  // name that does not expect an expression (`else`, `try`, a class name);
  // anywhere else it opens an object literal.
  const braceOpensBlock = (): boolean => {
    const last = tokens.at(-1);
    if (last === undefined) return true;
    if (last.type === 'name') {
      const keyword = lastKeyword();
      if (keyword === 'of') return last.operator !== true;
      return keyword === null || !EXPRESSION_KEYWORDS.has(keyword);
    }
    if (last.type !== 'punct') return false;
    if (last.value === '>' && isPunct(tokens.at(-2), '=')) return true;
    return [';', '{', '}', ')'].includes(last.value);
  };

  // Whether the token before index `at` leaves `function` or `class` in an
  // expression rather than starting a declaration.
  const inExpressionAt = (at: number): boolean => {
    let before = at - 1;
    if (isNameToken(tokens[before], 'async')) before -= 1;
    const token = tokens[before];
    if (token === undefined) return false;
    if (token.type === 'punct')
      return ![';', '{', '}', ')'].includes(token.value);
    if (token.type === 'name') {
      return !['default', 'do', 'else', 'export'].includes(token.value);
    }
    return true;
  };

  // A block `{` that opens the body of a function or class expression ends
  // an expression, so a `/` after its `}` is division, as in
  // `const f = function () {} / 2` or `const C = class extends m(B) {} / 2`
  // (issues #4917 and #4979).
  const blockIsExpressionBody = (): boolean => {
    const last = tokens.at(-1);
    if (last?.type === 'punct' && last.value === ')') {
      let at = (last.openIndex ?? 0) - 1;
      if (tokens[at]?.type === 'name' && !isNameToken(tokens[at], 'function')) {
        at -= 1;
      }
      if (isPunct(tokens[at], '*')) at -= 1;
      if (
        isNameToken(tokens[at], 'function') &&
        !isPunct(tokens[at - 1], '.')
      ) {
        return inExpressionAt(at);
      }
      // Not a function head: the `)` may end a call or parenthesized
      // superclass, so read on as a class head.
    }
    // `class {`, `class Name {`, or `class Name extends Heritage {`, where
    // Heritage is a name, a dotted name, a call such as `mixin(Base)`, or a
    // parenthesized expression such as `(Base)` (issue #4979). The walk steps
    // back over names, `.`, and whole parenthesized groups, and it jumps from
    // a property segment of a dotted name such as `a.b.c` straight to the
    // first segment (issue #4989). Each of these moves counts as one step, so
    // a long semicolon-free chain of calls is not rescanned at every `{`, and
    // a dotted name of any length costs two steps. A class name is never
    // followed by `(`, so a walk that jumped a group must also have passed
    // `extends`. A `class` after `.` is a property name, as in
    // `ns.class(Base)`, so the walk steps over it.
    let at = tokens.length - 1;
    let steps = 0;
    let jumpedGroup = false;
    let sawExtends = false;
    while (at >= 0 && steps < 16) {
      const token = tokens[at];
      if (isNameToken(token, 'class') && !isPunct(tokens[at - 1], '.')) break;
      if (token?.type === 'punct' && token.value === ')') {
        if (token.openIndex === undefined) return false;
        jumpedGroup = true;
        at = token.openIndex - 1;
      } else if (token?.type === 'name' && token.chainStart !== undefined) {
        // The next step reads the first segment as a plain name.
        at = token.chainStart;
      } else if (token?.type === 'name' || isPunct(token, '.')) {
        if (isNameToken(token, 'extends') && !isPunct(tokens[at - 1], '.')) {
          sawExtends = true;
        }
        at -= 1;
      } else {
        return false;
      }
      steps += 1;
    }
    return (
      isNameToken(tokens[at], 'class') &&
      !isPunct(tokens[at - 1], '.') &&
      (!jumpedGroup || sawExtends) &&
      inExpressionAt(at)
    );
  };

  // Template text from `start`, just after a backtick (`opening`) or after
  // the `}` that closed a substitution. A template with no substitution is
  // one string token; otherwise its text pieces are boundary tokens only.
  const scanTemplate = (start: number, opening: boolean): number => {
    let cursor = start;
    while (cursor < source.length) {
      const character = source[cursor];
      if (character === '\\') {
        cursor += 2;
        continue;
      }
      if (character === '`') {
        tokens.push(
          opening
            ? { type: 'string', value: source.slice(start, cursor) }
            : { type: 'template', value: 'tail' },
        );
        return cursor + 1;
      }
      if (character === '$' && source[cursor + 1] === '{') {
        tokens.push({ type: 'template', value: opening ? 'head' : 'middle' });
        braces.push('substitution');
        return cursor + 2;
      }
      cursor += 1;
    }
    tokens.push({ type: 'template', value: 'tail' });
    return source.length;
  };

  while (index < source.length) {
    const character = source[index];
    const next = source[index + 1];
    if (/\s/.test(character)) {
      index += 1;
    } else if (character === '/' && next === '/') {
      index = skipLineComment(source, index);
    } else if (character === '/' && next === '*') {
      const close = source.indexOf('*/', index + 2);
      index = close < 0 ? source.length : close + 2;
    } else if (character === "'" || character === '"') {
      const literal = readQuotedString(source, index);
      tokens.push({ type: 'string', value: literal.value });
      index = literal.nextIndex;
    } else if (character === '`') {
      index = scanTemplate(index + 1, true);
    } else if (character === '/') {
      const end = regexAllowed() ? scanRegexLiteral(source, index) : -1;
      if (end > 0) {
        tokens.push({ type: 'literal' });
        index = end;
      } else {
        tokens.push({ type: 'punct', value: '/' });
        index += 1;
      }
    } else if (character === '{') {
      braces.push(
        braceOpensBlock()
          ? blockIsExpressionBody()
            ? 'body'
            : 'block'
          : 'expression',
      );
      tokens.push({ type: 'punct', value: '{' });
      index += 1;
    } else if (character === '}') {
      const opened = braces.pop();
      if (opened === 'substitution') {
        index = scanTemplate(index + 1, false);
      } else {
        tokens.push({
          type: 'punct',
          value: '}',
          regexAfter: opened === 'block',
        });
        index += 1;
      }
    } else if (character === '(') {
      const keyword = lastKeyword();
      const forHead =
        keyword === 'for' ||
        (keyword === 'await' &&
          isNameToken(tokens.at(-2), 'for') &&
          !isPunct(tokens.at(-3), '.'));
      parens.push({
        openIndex: tokens.length,
        control:
          forHead || (keyword !== null && CONTROL_HEAD_KEYWORDS.has(keyword)),
        forHead,
        sawOf: false,
      });
      tokens.push({ type: 'punct', value: '(' });
      index += 1;
    } else if (character === ')') {
      const opened = parens.pop();
      tokens.push({
        type: 'punct',
        value: ')',
        regexAfter: opened?.control === true,
        openIndex: opened?.openIndex,
      });
      index += 1;
    } else if (
      /[0-9]/.test(character) ||
      (character === '.' && /[0-9]/.test(next ?? ''))
    ) {
      index += 1;
      while (isIdentifierPart(source[index]) || source[index] === '.') {
        index += 1;
      }
      tokens.push({ type: 'literal' });
    } else if (character === '#' || isIdentifierPart(character)) {
      const start = index;
      index += 1;
      while (isIdentifierPart(source[index])) index += 1;
      const value = source.slice(start, index);
      // `of` is an ordinary identifier except as the operator of a `for`
      // head, where it follows the binding: a name other than a declaration
      // or expression keyword (so `for (x in of / 2)` stays division), or the
      // `]` or `}` of a destructuring pattern.
      const previous = tokens.at(-1);
      const head = parens.at(-1);
      const operator =
        value === 'of' &&
        !isPunct(previous, '.') &&
        head?.forHead === true &&
        !head.sawOf &&
        ((previous?.type === 'name' &&
          !['const', 'let', 'var'].includes(previous.value) &&
          !EXPRESSION_KEYWORDS.has(previous.value)) ||
          isPunct(previous, ']') ||
          isPunct(previous, '}'));
      if (operator && head !== undefined) head.sawOf = true;
      const token: Extract<SourceToken, { type: 'name' }> = {
        type: 'name',
        value,
      };
      if (operator) token.operator = true;
      const owner = tokens.at(-2);
      if (isPunct(previous, '.') && owner?.type === 'name') {
        token.chainStart = owner.chainStart ?? tokens.length - 2;
      }
      tokens.push(token);
    } else if ((character === '+' || character === '-') && next === character) {
      tokens.push({ type: 'punct', value: `${character}${character}` });
      index += 2;
    } else {
      tokens.push({ type: 'punct', value: character });
      index += 1;
    }
  }
  return tokens;
}

function isPunct(token: SourceToken | undefined, value: string): boolean {
  return token?.type === 'punct' && token.value === value;
}

function isNameToken(token: SourceToken | undefined, value: string): boolean {
  return token?.type === 'name' && token.value === value;
}

interface ModuleClause {
  specifier: string;
  bindings: { imported: string; local: string }[];
  /** The local name of a `* as name` namespace binding, if any. */
  namespace: string | null;
  /** The index of the specifier token that ends the clause. */
  end: number;
}

/**
 * The `from '<specifier>'` that ends an import or re-export clause starting at
 * `start`, with the named bindings inside its braces, or null when the tokens
 * are not such a clause (for example `export const value = ...`).
 */
function readModuleClause(
  tokens: readonly SourceToken[],
  start: number,
): ModuleClause | null {
  const bindings: ModuleClause['bindings'] = [];
  let namespace: string | null = null;
  let depth = 0;
  let index = start;
  while (index < tokens.length) {
    const token = tokens[index];
    if (token.type === 'name') {
      const following = tokens[index + 1];
      if (
        token.value === 'from' &&
        depth === 0 &&
        following?.type === 'string'
      ) {
        return {
          specifier: following.value,
          bindings,
          namespace,
          end: index + 1,
        };
      }
      if (depth > 0) {
        const alias = tokens[index + 2];
        if (isNameToken(following, 'as') && alias?.type === 'name') {
          bindings.push({ imported: token.value, local: alias.value });
          index += 3;
          continue;
        }
        bindings.push({ imported: token.value, local: token.value });
      }
      index += 1;
      continue;
    }
    if (token.type === 'string' && depth > 0) {
      index += 1;
      continue;
    }
    if (isPunct(token, '*') && depth === 0) {
      const alias = tokens[index + 2];
      if (isNameToken(tokens[index + 1], 'as') && alias?.type === 'name') {
        namespace = alias.value;
        index += 3;
        continue;
      }
    }
    if (isPunct(token, '{')) {
      depth += 1;
    } else if (isPunct(token, '}')) {
      depth -= 1;
      if (depth < 0) return null;
    } else if (!isPunct(token, ',') && !isPunct(token, '*')) {
      return null;
    }
    index += 1;
  }
  return null;
}

/**
 * The string literal a call starting at `start` passes as its only argument
 * (`(<literal>)`, `(<literal>,)`, or an optional call `?.(<literal>)`), or
 * null when the tokens there are not such a call.
 */
function readLiteralCallArgument(
  tokens: readonly SourceToken[],
  start: number,
): string | null {
  let index = start;
  if (isPunct(tokens[index], '?') && isPunct(tokens[index + 1], '.')) {
    index += 2;
  }
  if (!isPunct(tokens[index], '(')) return null;
  const argument = tokens[index + 1];
  let close = index + 2;
  if (isPunct(tokens[close], ',')) close += 1;
  return argument?.type === 'string' && isPunct(tokens[close], ')')
    ? argument.value
    : null;
}

interface HelperSourceDependencies {
  /** Relative static and dynamic import specifiers. */
  imports: string[];
  /** Script paths passed to runHelper, with the run-helper module specifier. */
  delegated: { module: string; path: string }[];
  /**
   * How many uses of runHelper this scan cannot resolve to one script: a call
   * without one string literal, a reference that is not a call (an alias or a
   * value passed on), or `runHelper` imported from a module that is not
   * run-helper itself.
   */
  unresolvedDelegations: number;
}

function findHelperSourceDependencies(
  source: string,
): HelperSourceDependencies {
  const tokens = tokenizeJavaScript(source);
  const imports = new Set<string>();
  const runHelperBindings = new Map<string, string>();
  const runHelperNamespaces = new Map<string, string>();
  // Token ranges of import declarations, whose binding names are not uses.
  const declarations: [number, number][] = [];
  let unresolvedDelegations = 0;
  const addImport = (specifier: string): void => {
    if (specifier.startsWith('.')) imports.add(specifier);
  };

  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (token.type !== 'name' || isPunct(tokens[index - 1], '.')) continue;
    const next = tokens[index + 1];
    if (token.value === 'import') {
      if (isPunct(next, '.')) continue;
      if (isPunct(next, '(')) {
        const argument = tokens[index + 2];
        const after = tokens[index + 3];
        if (
          argument?.type === 'string' &&
          (isPunct(after, ')') || isPunct(after, ','))
        ) {
          addImport(argument.value);
        }
        continue;
      }
      if (next?.type === 'string') {
        addImport(next.value);
        continue;
      }
      const clause = readModuleClause(tokens, index + 1);
      if (clause === null) continue;
      addImport(clause.specifier);
      declarations.push([index, clause.end]);
      const fromRunHelper =
        clause.specifier.startsWith('.') &&
        RUN_HELPER_MODULE_PATTERN.test(clause.specifier);
      for (const binding of clause.bindings) {
        if (binding.imported !== 'runHelper') continue;
        if (fromRunHelper) {
          runHelperBindings.set(binding.local, clause.specifier);
        } else {
          unresolvedDelegations += 1;
        }
      }
      if (fromRunHelper && clause.namespace !== null) {
        runHelperNamespaces.set(clause.namespace, clause.specifier);
      }
    } else if (token.value === 'export') {
      if (
        !isPunct(next, '{') &&
        !isPunct(next, '*') &&
        !isNameToken(next, 'type')
      ) {
        continue;
      }
      const clause = readModuleClause(tokens, index + 1);
      if (clause !== null) addImport(clause.specifier);
    }
  }

  // Every use of a runHelper binding must be a call with one string literal,
  // directly or through a run-helper namespace (`helpers.runHelper(...)`).
  // Any other use could run a script this scan cannot name, so it counts as
  // unresolved and strict validation refuses the wrapper. So does a
  // `.runHelper` member of anything but a run-helper namespace, such as a
  // namespace or default import of another module.
  const delegated: HelperSourceDependencies['delegated'] = [];
  const inDeclaration = (index: number): boolean =>
    declarations.some(([start, end]) => index >= start && index <= end);
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index];
    if (
      token.type !== 'name' ||
      (token.value !== 'runHelper' &&
        !runHelperBindings.has(token.value) &&
        !runHelperNamespaces.has(token.value)) ||
      inDeclaration(index)
    ) {
      continue;
    }
    if (isPunct(tokens[index - 1], '.')) {
      const object = tokens[index - 2];
      if (
        token.value === 'runHelper' &&
        !(
          object?.type === 'name' &&
          runHelperNamespaces.has(object.value) &&
          !isPunct(tokens[index - 3], '.')
        )
      ) {
        unresolvedDelegations += 1;
      }
      continue;
    }
    let module = runHelperBindings.get(token.value);
    let callStart = index + 1;
    if (module === undefined) {
      module = runHelperNamespaces.get(token.value);
      if (module === undefined) continue;
      if (isPunct(tokens[index + 1], '.')) {
        if (!isNameToken(tokens[index + 2], 'runHelper')) continue;
        callStart = index + 3;
      }
    }
    const path = readLiteralCallArgument(tokens, callStart);
    if (path === null) {
      unresolvedDelegations += 1;
    } else {
      delegated.push({ module, path });
    }
  }
  return { imports: [...imports], delegated, unresolvedDelegations };
}

/** The file a runHelper call spawns, resolved as bin/run-helper.mjs does. */
function resolveDelegatedEntry(
  fromFile: string,
  delegation: { module: string; path: string },
): string {
  const runHelperModule = resolveRelativeImport(fromFile, delegation.module);
  return runHelperModule
    ? resolve(dirname(runHelperModule), delegation.path)
    : '';
}

function resolveRelativeImport(fromFile: string, specifier: string): string {
  const directory = dirname(fromFile);
  const basePath = resolve(directory, specifier);
  const candidates = existsSync(basePath)
    ? [basePath]
    : SCRIPT_FILE_EXTENSIONS.map((extension) => `${basePath}${extension}`);

  return candidates.find((candidate) => existsSync(candidate)) ?? '';
}

function relativePath(root: string, target: string): string {
  return relative(root, target).replaceAll('\\', '/');
}
